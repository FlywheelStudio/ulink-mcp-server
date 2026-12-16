import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { OAuthTokens } from "../oauth.js";

// Real filesystem under a temp HOME. homedir() is read when token-store is
// imported, so the temp dir must exist before that.
const { tempHome } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require("node:fs") as typeof import("node:fs");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require("node:os") as typeof import("node:os");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require("node:path") as typeof import("node:path");
  return { tempHome: fs.mkdtempSync(path.join(os.tmpdir(), "ulink-mcp-store-")) };
});

vi.mock("node:os", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:os")>();
  return { ...original, homedir: () => tempHome };
});

import {
  loadRefreshTokenFromDisk,
  loadTokensFromDisk,
  saveTokensToDisk,
} from "../token-store.js";

const configDir = join(tempHome, ".ulink");
const configPath = join(configDir, "config.json");

const readConfig = () => JSON.parse(readFileSync(configPath, "utf-8"));
const writeConfig = (config: unknown) => {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
};
const jwt = (claims: Record<string, unknown>) =>
  `eyJhbGciOiJFUzI1NiJ9.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

const future = () => new Date(Date.now() + 3600_000).toISOString();

const dotfilesDir = join(tempHome, "dotfiles");

beforeEach(() => {
  rmSync(configDir, { recursive: true, force: true });
  rmSync(dotfilesDir, { recursive: true, force: true });
});

afterAll(() => {
  rmSync(tempHome, { recursive: true, force: true });
});

describe("atomic config writes", () => {
  const tokens: OAuthTokens = {
    accessToken: "a",
    refreshToken: "r",
    expiresAt: Date.now() + 3600_000,
  };

  it("replaces config.json by rename, leaves no temp file, and keeps mode 0600", () => {
    writeConfig({ projects: ["p1"] });
    const before = statSync(configPath).ino;

    saveTokensToDisk(tokens);

    // A new inode means the file was swapped in, not truncated and rewritten.
    expect(statSync(configPath).ino).not.toBe(before);
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
    expect(readdirSync(configDir)).toEqual(["config.json"]);
    expect(readConfig().projects).toEqual(["p1"]);
    expect(loadTokensFromDisk()?.accessToken).toBe("a");
  });

  it("removes the temp file when the rename fails", () => {
    // A non-empty directory at config.json makes renameSync fail.
    mkdirSync(join(configPath, "blocker"), { recursive: true });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});

    saveTokensToDisk(tokens);

    expect(spy).toHaveBeenCalledWith("Failed to save tokens to disk:", expect.any(Error));
    expect(readdirSync(configDir)).toEqual(["config.json"]);
    spy.mockRestore();
  });
});

describe("symlinked config.json", () => {
  const tokens: OAuthTokens = { accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3600_000 };

  it.skipIf(process.platform === "win32")("writes through the link and keeps it a link", () => {
    mkdirSync(dotfilesDir, { recursive: true });
    const target = join(dotfilesDir, "ulink-config.json");
    writeFileSync(target, JSON.stringify({ projects: ["p1"] }));
    mkdirSync(configDir, { recursive: true });
    symlinkSync(target, configPath);

    saveTokensToDisk(tokens);

    expect(lstatSync(configPath).isSymbolicLink()).toBe(true);
    const written = JSON.parse(readFileSync(target, "utf-8"));
    expect(written.projects).toEqual(["p1"]);
    expect(typeof written.auth_encrypted).toBe("string");
    expect(statSync(target).mode & 0o777).toBe(0o600);
    expect(readdirSync(dotfilesDir)).toEqual(["ulink-config.json"]);
    expect(readdirSync(configDir)).toEqual(["config.json"]);
    expect(loadTokensFromDisk()?.accessToken).toBe("a");
  });

  it.skipIf(process.platform === "win32")("creates the target of a dangling link and keeps the link", () => {
    const target = join(dotfilesDir, "nested", "ulink-config.json");
    mkdirSync(configDir, { recursive: true });
    symlinkSync(target, configPath);

    saveTokensToDisk(tokens);

    expect(lstatSync(configPath).isSymbolicLink()).toBe(true);
    expect(typeof JSON.parse(readFileSync(target, "utf-8")).auth_encrypted).toBe("string");
    expect(readdirSync(configDir)).toEqual(["config.json"]);
    expect(loadTokensFromDisk()?.accessToken).toBe("a");
  });

  it.skipIf(process.platform === "win32")("follows a chain of relative links to the final target", () => {
    mkdirSync(join(dotfilesDir, "real"), { recursive: true });
    const target = join(dotfilesDir, "real", "config.json");
    writeFileSync(target, JSON.stringify({ projects: ["p1"] }));
    // dotfiles/hop.json -> real/config.json (relative to dotfiles/)
    symlinkSync(join("real", "config.json"), join(dotfilesDir, "hop.json"));
    mkdirSync(configDir, { recursive: true });
    // ~/.ulink/config.json -> ../dotfiles/hop.json (relative to ~/.ulink/)
    symlinkSync(join("..", "dotfiles", "hop.json"), configPath);

    saveTokensToDisk(tokens);

    expect(lstatSync(configPath).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(dotfilesDir, "hop.json")).isSymbolicLink()).toBe(true);
    const written = JSON.parse(readFileSync(target, "utf-8"));
    expect(written.projects).toEqual(["p1"]);
    expect(typeof written.auth_encrypted).toBe("string");
    expect(readdirSync(join(dotfilesDir, "real"))).toEqual(["config.json"]);
  });

  it.skipIf(process.platform === "win32")("resolves .. in a dangling link from the real directory, not lexically", () => {
    // ~/.ulink -> dotfiles/ulinkdir, config.json -> ../shared/config.json (missing).
    // The target is dotfiles/shared/config.json, not ~/shared/config.json.
    const realDir = join(dotfilesDir, "ulinkdir");
    mkdirSync(realDir, { recursive: true });
    rmSync(configDir, { recursive: true, force: true });
    symlinkSync(realDir, configDir);
    symlinkSync(join("..", "shared", "config.json"), join(realDir, "config.json"));
    const lexical = join(tempHome, "shared");

    try {
      saveTokensToDisk(tokens);

      const target = join(dotfilesDir, "shared", "config.json");
      expect(typeof JSON.parse(readFileSync(target, "utf-8")).auth_encrypted).toBe("string");
      expect(lstatSync(join(realDir, "config.json")).isSymbolicLink()).toBe(true);
      expect(existsSync(lexical)).toBe(false);
      expect(loadTokensFromDisk()?.accessToken).toBe("a");
    } finally {
      rmSync(configDir, { force: true });
      rmSync(lexical, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("does not save through a symlink loop", () => {
    mkdirSync(configDir, { recursive: true });
    symlinkSync("config.json", configPath);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});

    saveTokensToDisk(tokens);

    expect(spy).toHaveBeenCalledWith("Failed to save tokens to disk:", expect.objectContaining({ code: "ELOOP" }));
    expect(lstatSync(configPath).isSymbolicLink()).toBe(true);
    spy.mockRestore();
  });
});

describe("leftover temp files", () => {
  const tokens: OAuthTokens = { accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3600_000 };

  it("removes temp files older than ten minutes and keeps recent ones", () => {
    writeConfig({ projects: ["p1"] });
    const stale = join(configDir, ".config.json.111.aaaaaaaaaaaa.tmp");
    const recent = join(configDir, ".config.json.222.bbbbbbbbbbbb.tmp");
    const unrelated = join(configDir, "notes.tmp");
    // Same prefix and suffix, but not a name this code creates.
    const lookalikes = [".config.json.backup.tmp", ".config.json.111.ABCDEF123456.tmp", ".config.json.111.abc.tmp"].map((n) =>
      join(configDir, n),
    );
    for (const f of [stale, recent, unrelated, ...lookalikes]) writeFileSync(f, "{}");
    const old = new Date(Date.now() - 11 * 60_000);
    for (const f of [stale, unrelated, ...lookalikes]) utimesSync(f, old, old);

    saveTokensToDisk(tokens);

    expect(readdirSync(configDir).sort()).toEqual(
      [
        ".config.json.111.ABCDEF123456.tmp",
        ".config.json.111.abc.tmp",
        ".config.json.222.bbbbbbbbbbbb.tmp",
        ".config.json.backup.tmp",
        "config.json",
        "notes.tmp",
      ].sort(),
    );
  });
});

describe("CLI jwt auth together with auth_encrypted", () => {
  // Reachable today only by hand edit: a decryptable auth_encrypted next to a
  // CLI jwt auth. The shared `auth` session must win for loads and the guard.
  const seed = () => {
    saveTokensToDisk({ accessToken: "enc-access", refreshToken: "enc-refresh", expiresAt: Date.now() + 3600_000 });
    const config = readConfig();
    expect(typeof config.auth_encrypted).toBe("string");
    config.auth = {
      type: "jwt",
      token: "cli-access",
      refreshToken: "cli-refresh",
      expiresAt: future(),
      user: { email: "dev@example.com", userId: "u-1" },
    };
    writeConfig(config);
  };

  it("loads tokens and the refresh token from auth, not auth_encrypted", () => {
    seed();
    expect(loadTokensFromDisk()?.accessToken).toBe("cli-access");
    expect(loadTokensFromDisk()?.refreshToken).toBe("cli-refresh");
    expect(loadRefreshTokenFromDisk()).toBe("cli-refresh");
  });

  it("saves the refreshed tokens when the loaded refresh token is passed to the guard", () => {
    seed();
    const previous = loadRefreshTokenFromDisk();

    saveTokensToDisk({ accessToken: "new-access", refreshToken: "new-refresh", expiresAt: Date.now() + 3600_000 }, previous);

    const config = readConfig();
    expect(config.auth.token).toBe("new-access");
    expect(config.auth.refreshToken).toBe("new-refresh");
    expect(config.auth_encrypted).toBeUndefined();
    expect(loadRefreshTokenFromDisk()).toBe("new-refresh");
  });

  it("still uses auth_encrypted when auth is an API key", () => {
    saveTokensToDisk({ accessToken: "enc-access", refreshToken: "enc-refresh", expiresAt: Date.now() + 3600_000 });
    const config = readConfig();
    config.auth = { type: "apiKey", apiKey: "ulk_cli_key" };
    writeConfig(config);

    expect(loadTokensFromDisk()?.accessToken).toBe("enc-access");
    expect(loadRefreshTokenFromDisk()).toBe("enc-refresh");
  });
});

describe("sign-in into a CLI jwt auth: user", () => {
  const cliAuth = () =>
    writeConfig({
      auth: {
        type: "jwt",
        token: "cli-access",
        refreshToken: "cli-refresh",
        expiresAt: future(),
        user: { email: "b@example.com", userId: "u-b" },
      },
    });
  const signIn = (accessToken: string) =>
    saveTokensToDisk({ accessToken, refreshToken: "new-refresh", expiresAt: Date.now() + 3600_000 });

  it("drops user when the access token claims cannot be decoded", () => {
    cliAuth();
    signIn("not-a-jwt");
    expect(readConfig().auth.user).toBeUndefined();
    expect(readConfig().auth.token).toBe("not-a-jwt");
  });

  it("drops user when the access token has no sub", () => {
    cliAuth();
    signIn(jwt({ email: "a@example.com" }));
    expect(readConfig().auth.user).toBeUndefined();
  });

  it("sets user with an empty email when sub differs and email is missing", () => {
    cliAuth();
    signIn(jwt({ sub: "u-a" }));
    expect(readConfig().auth.user).toEqual({ email: "", userId: "u-a" });
  });

  it("keeps user when sub matches the stored user id", () => {
    cliAuth();
    signIn(jwt({ sub: "u-b" }));
    expect(readConfig().auth.user).toEqual({ email: "b@example.com", userId: "u-b" });
  });

  it("sets user when the stored auth has none", () => {
    writeConfig({ auth: { type: "jwt", token: "t", refreshToken: "r", expiresAt: future() } });
    signIn(jwt({ sub: "u-a", email: "a@example.com" }));
    expect(readConfig().auth.user).toEqual({ email: "a@example.com", userId: "u-a" });
  });
});
