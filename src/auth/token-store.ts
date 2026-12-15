import { readFileSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { createCipheriv, createDecipheriv, scryptSync, randomBytes } from "node:crypto";
import { homedir, hostname, userInfo } from "node:os";
import { join } from "node:path";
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
 * Load OAuthTokens from ~/.ulink/config.json if present and valid.
 * Supports both encrypted (v2) and legacy plaintext (v1) formats.
 * Returns undefined if file missing, auth missing, or expired.
 */
export function loadTokensFromDisk(): OAuthTokens | undefined {
  try {
    const raw = readFileSync(CONFIG_PATH, "utf-8");
    const config = JSON.parse(raw) as Record<string, unknown>;

    // Try encrypted format first
    if (typeof config.auth_encrypted === "string") {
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

    // Try encrypted format first
    if (typeof config.auth_encrypted === "string") {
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
 * Persist OAuthTokens to ~/.ulink/config.json.
 * Preserves projects, supabaseUrl, supabaseAnonKey and all other fields.
 *
 * If the ulink CLI is signed in (plaintext `auth` with type "jwt"), the CLI
 * and the MCP share that session: update `auth` in place with the new tokens
 * (keeping `type`, `user` and any other fields) and drop `auth_encrypted`, so
 * there is one copy of the rotating refresh token. The CLI reads only `auth`
 * (ulink_cli lib/models/auth_config.dart). Otherwise write `auth_encrypted`.
 */
export function saveTokensToDisk(tokens: OAuthTokens): void {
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

    const cliAuth = config.auth;
    if (
      cliAuth !== null &&
      typeof cliAuth === "object" &&
      !Array.isArray(cliAuth) &&
      (cliAuth as Record<string, unknown>).type === "jwt"
    ) {
      // CLI session: update in place, never delete it.
      config.auth = {
        ...(cliAuth as Record<string, unknown>),
        token: authData.token,
        refreshToken: authData.refreshToken,
        expiresAt: authData.expiresAt,
      };
      delete config.auth_encrypted;
    } else {
      // MCP-only (or a CLI API-key login, left untouched).
      config.auth_encrypted = encrypt(JSON.stringify(authData));
    }

    mkdirSync(CONFIG_DIR, { recursive: true });
    writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", "utf-8");
    chmodSync(CONFIG_PATH, 0o600);
  } catch (err) {
    console.error("Failed to save tokens to disk:", err);
  }
}
