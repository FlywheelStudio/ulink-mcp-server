import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  lstatSync,
  readlinkSync,
  realpathSync,
  readdirSync,
  statSync,
} from "node:fs";
import { createCipheriv, createDecipheriv, scryptSync, randomBytes } from "node:crypto";
import { homedir, hostname, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { OAuthTokens } from "./oauth.js";

const CONFIG_DIR = join(homedir(), ".ulink");
const CONFIG_PATH = join(CONFIG_DIR, "config.json");

// ---------------------------------------------------------------------------
// Encryption helpers — AES-256-GCM with machine-derived key
// ---------------------------------------------------------------------------

const ENCRYPTION_ALGORITHM = "aes-256-gcm";
const SALT = "ulink-mcp-token-store-v1";

/**
 * Derive a stable encryption key from machine-specific data.
 * Not as strong as OS keychain, but prevents casual reading of tokens
 * by other tools, backup services, or cloud sync.
 */
function deriveKey(): Buffer {
  const material = `${hostname()}:${userInfo().username}:${homedir()}`;
  return scryptSync(material, SALT, 32);
}

function encrypt(plaintext: string): string {
  const key = deriveKey();
  const iv = randomBytes(16);
  const cipher = createCipheriv(ENCRYPTION_ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf-8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  // Format: base64(iv):base64(tag):base64(ciphertext)
  return `${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`;
}

function decrypt(encoded: string): string {
  const parts = encoded.split(":");
  if (parts.length !== 3) throw new Error("Invalid encrypted format");
  const [ivB64, tagB64, dataB64] = parts;
  const key = deriveKey();
  const decipher = createDecipheriv(ENCRYPTION_ALGORITHM, key, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf-8");
}

// ---------------------------------------------------------------------------
// Legacy plaintext format (for migration)
// ---------------------------------------------------------------------------

interface CliAuthSection {
  type: string;
  token: string;
  refreshToken: string;
  expiresAt: string;
  user?: { email?: string; userId?: string };
}

/**
 * True when `auth` is the CLI's plaintext JWT session. The CLI and the MCP
 * share that session, so while it exists it is the only source of tokens:
 * `auth_encrypted` is ignored, and the save guard compares against it.
 */
function isCliJwtSession(auth: unknown): auth is Record<string, unknown> {
  return (
    auth !== null &&
    typeof auth === "object" &&
    !Array.isArray(auth) &&
    (auth as Record<string, unknown>).type === "jwt"
  );
}

/**
 * Load OAuthTokens from ~/.ulink/config.json if present and valid.
 * Supports both encrypted (v2) and legacy plaintext (v1) formats.
 * Returns undefined if file missing, auth missing, or expired.
 */
export function loadTokensFromDisk(): OAuthTokens | undefined {
  try {
    const raw = readFileSync(CONFIG_PATH, "utf-8");
    const config = JSON.parse(raw) as Record<string, unknown>;

    // Encrypted format, unless the CLI's shared JWT session is present
    if (!isCliJwtSession(config.auth) && typeof config.auth_encrypted === "string") {
      try {
        const decrypted = decrypt(config.auth_encrypted);
        const auth = JSON.parse(decrypted) as CliAuthSection;
        const expiresAt = new Date(auth.expiresAt).getTime();
        if (Number.isNaN(expiresAt) || expiresAt <= Date.now()) {
          return undefined;
        }
        return {
          accessToken: auth.token,
          refreshToken: auth.refreshToken,
          expiresAt,
        };
      } catch {
        // Decryption failed (e.g. machine changed) — fall through to legacy
      }
    }

    // Legacy plaintext format
    const auth = config.auth as CliAuthSection | undefined;
    if (!auth || auth.type !== "jwt" || !auth.token || !auth.refreshToken) {
      return undefined;
    }

    const expiresAt = new Date(auth.expiresAt).getTime();
    if (Number.isNaN(expiresAt) || expiresAt <= Date.now()) {
      return undefined;
    }

    // Loading never writes the file. The plaintext `auth` section belongs to
    // the ulink CLI, which reads only that key; rewriting it here signed the
    // CLI out.
    return {
      accessToken: auth.token,
      refreshToken: auth.refreshToken,
      expiresAt,
    };
  } catch {
    return undefined;
  }
}

/**
 * Load just the refresh token from ~/.ulink/config.json, ignoring access token expiry.
 * Used by check_auth_status to attempt token refresh when access token is expired.
 * Returns undefined if no config, no auth, or no refresh token found.
 */
export function loadRefreshTokenFromDisk(): string | undefined {
  try {
    const raw = readFileSync(CONFIG_PATH, "utf-8");
    const config = JSON.parse(raw) as Record<string, unknown>;

    // Encrypted format, unless the CLI's shared JWT session is present
    if (!isCliJwtSession(config.auth) && typeof config.auth_encrypted === "string") {
      try {
        const decrypted = decrypt(config.auth_encrypted);
        const auth = JSON.parse(decrypted) as CliAuthSection;
        return auth.refreshToken || undefined;
      } catch {
        // Decryption failed — fall through to legacy
      }
    }

    // Legacy plaintext format
    const auth = config.auth as CliAuthSection | undefined;
    if (auth?.refreshToken) {
      return auth.refreshToken;
    }

    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Read the `sub` and `email` claims from a JWT access token without verifying
 * it (the token came straight from the auth server). Returns undefined when
 * the token cannot be decoded or has no string `sub`; `email` is "" when
 * missing.
 */
function userFromAccessToken(token: string): { email: string; userId: string } | undefined {
  try {
    const payload = token.split(".")[1];
    if (!payload) return undefined;
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf-8")) as Record<string, unknown>;
    if (typeof claims.sub !== "string" || claims.sub === "") return undefined;
    return { email: typeof claims.email === "string" ? claims.email : "", userId: claims.sub };
  } catch {
    return undefined;
  }
}

/** Rename errors that Windows returns while another process holds the target open. */
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_RETRY_DELAYS_MS = [20, 40, 80, 160, 320];
/** Temp files older than this are leftovers from a crashed save. */
const STALE_TEMP_MS = 10 * 60_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Same limit as Linux's MAXSYMLINKS. */
const MAX_SYMLINK_HOPS = 40;

/**
 * The file to replace. If config.json is a symlink (for example into a
 * dotfiles repo), write to its final target, so the link survives the rename.
 * A link whose target does not exist yet is followed too: the save creates the
 * target. If config.json does not exist at all, write config.json itself.
 */
function resolveConfigTarget(): string {
  try {
    return realpathSync(CONFIG_PATH);
  } catch (err) {
    // ENOENT: config.json is missing, or a link in the chain dangles.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  let path = CONFIG_PATH;
  for (let hop = 0; hop <= MAX_SYMLINK_HOPS; hop++) {
    let isLink: boolean;
    try {
      isLink = lstatSync(path).isSymbolicLink();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return path;
      throw err;
    }
    if (!isLink) return path;
    // Resolve against the link's real directory, not lexically: a ".." in the
    // link must climb from where the directory really is.
    let base = dirname(path);
    try {
      base = realpathSync(base);
    } catch {
      // Directory gone: keep the lexical path.
    }
    path = resolve(base, readlinkSync(path));
  }
  throw Object.assign(new Error(`Too many symbolic links at ${CONFIG_PATH}`), { code: "ELOOP" });
}

/**
 * On Windows, renaming over a file another process holds open (an antivirus
 * scan, an indexer, the CLI reading it) can fail with EPERM or EBUSY for a
 * moment. Retry with a short backoff. The target is never deleted first, so a
 * final failure leaves the old file intact.
 */
function renameWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const retryable = process.platform === "win32" && code !== undefined && RETRYABLE_RENAME_CODES.has(code);
      if (!retryable || attempt >= RENAME_RETRY_DELAYS_MS.length) throw err;
      sleepSync(RENAME_RETRY_DELAYS_MS[attempt]);
    }
  }
}

/** Best effort: remove temp files a crashed save left next to the target. */
function removeStaleTempFiles(dir: string, targetName: string): void {
  try {
    // Only names this code creates: .<name>.<pid>.<12 hex>.tmp
    const escaped = targetName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const ours = new RegExp(`^\\.${escaped}\\.\\d+\\.[0-9a-f]{12}\\.tmp$`);
    const cutoff = Date.now() - STALE_TEMP_MS;
    for (const name of readdirSync(dir)) {
      if (!ours.test(name)) continue;
      const path = join(dir, name);
      try {
        if (statSync(path).mtimeMs < cutoff) unlinkSync(path);
      } catch {
        // Gone already, or not ours to remove.
      }
    }
  } catch {
    // Directory unreadable: leave it.
  }
}

/**
 * Write config.json atomically: write a 0600 temp file next to the real file
 * (the symlink target, if config.json is a link), then rename it over that
 * file, so a concurrent reader (the CLI or another MCP process) never sees a
 * partly written file.
 */
function writeConfigAtomic(config: Record<string, unknown>): void {
  mkdirSync(CONFIG_DIR, { recursive: true });
  const target = resolveConfigTarget();
  const dir = dirname(target);
  const name = basename(target);
  if (dir !== CONFIG_DIR) mkdirSync(dir, { recursive: true });
  removeStaleTempFiles(dir, name);
  const tmpPath = join(dir, `.${name}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmpPath, JSON.stringify(config, null, 2) + "\n", { encoding: "utf-8", mode: 0o600, flag: "wx" });
    renameWithRetry(tmpPath, target);
  } catch (err) {
    // EEXIST: the temp name belongs to another writer; leave its file alone.
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Temp file was never created or is already gone.
      }
    }
    throw err;
  }
}

/**
 * Persist OAuthTokens to ~/.ulink/config.json.
 * Preserves projects, supabaseUrl, supabaseAnonKey and all other fields.
 *
 * If the ulink CLI is signed in (plaintext `auth` with type "jwt"), the CLI
 * and the MCP share that session: update `auth` in place with the new tokens
 * (keeping `type` and any other fields) and drop `auth_encrypted`, so there is
 * one copy of the rotating refresh token. The CLI reads only `auth`
 * (ulink_cli lib/models/auth_config.dart). Otherwise write `auth_encrypted`.
 *
 * `previousRefreshToken` is the refresh token that was exchanged for `tokens`.
 * When given, the CLI's `auth` is updated only if it still holds that token.
 * If it holds a different one, the CLI signed in or refreshed meanwhile; the
 * file is left alone so its newer session is not overwritten, and the caller
 * keeps `tokens` in memory only.
 *
 * Without `previousRefreshToken` (a fresh sign-in), `user` is set from the new
 * access token's `sub` and `email` claims when `sub` differs from the stored
 * user id, so the CLI does not show the previous account. If the claims
 * cannot be read, `user` is dropped, since it cannot be shown to match.
 */
export function saveTokensToDisk(tokens: OAuthTokens, previousRefreshToken?: string): void {
  try {
    let config: Record<string, unknown> = {};
    try {
      const raw = readFileSync(CONFIG_PATH, "utf-8");
      config = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      // File doesn't exist or is invalid — start fresh
    }

    const authData: CliAuthSection = {
      type: "jwt",
      token: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: new Date(tokens.expiresAt).toISOString(),
    };

    if (isCliJwtSession(config.auth)) {
      const current = config.auth;
      if (previousRefreshToken !== undefined && current.refreshToken !== previousRefreshToken) {
        // The CLI wrote a newer session since this refresh started.
        return;
      }
      // CLI session: update in place, never delete it.
      const updated: Record<string, unknown> = {
        ...current,
        token: authData.token,
        refreshToken: authData.refreshToken,
        expiresAt: authData.expiresAt,
      };
      if (previousRefreshToken === undefined) {
        const user = userFromAccessToken(tokens.accessToken);
        const storedUserId = (current.user as { userId?: unknown } | undefined)?.userId;
        if (!user) {
          delete updated.user;
        } else if (user.userId !== storedUserId) {
          updated.user = user;
        }
      }
      config.auth = updated;
      delete config.auth_encrypted;
    } else {
      // MCP-only (or a CLI API-key login, left untouched).
      config.auth_encrypted = encrypt(JSON.stringify(authData));
    }

    writeConfigAtomic(config);
  } catch (err) {
    console.error("Failed to save tokens to disk:", err);
  }
}
