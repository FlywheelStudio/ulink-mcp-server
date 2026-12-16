import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { OAuthTokens } from "../oauth.js";

// Mock node:fs
vi.mock("node:fs", () => ({
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
  mkdirSync: vi.fn(),
  renameSync: vi.fn(),
  unlinkSync: vi.fn(),
  lstatSync: vi.fn(),
  readlinkSync: vi.fn(),
  realpathSync: vi.fn(),
  readdirSync: vi.fn(),
  statSync: vi.fn(),
}));

// Mock node:os — must include hostname and userInfo for encryption key derivation
vi.mock("node:os", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:os")>();
  return {
    ...original,
    homedir: vi.fn(() => "/mock-home"),
    hostname: vi.fn(() => "mock-host"),
    userInfo: vi.fn(() => ({ username: "mock-user" })),
  };
});

import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  lstatSync,
  realpathSync,
  readdirSync,
} from "node:fs";
import { loadTokensFromDisk, saveTokensToDisk } from "../token-store.js";

const mockedReadFileSync = vi.mocked(readFileSync);
const mockedWriteFileSync = vi.mocked(writeFileSync);
const mockedMkdirSync = vi.mocked(mkdirSync);
const mockedRenameSync = vi.mocked(renameSync);
const mockedUnlinkSync = vi.mocked(unlinkSync);

// mockReset clears implementations before each test; restore pass-through
// defaults: config.json is not a symlink, and the directory has no temp files.
beforeEach(() => {
  vi.mocked(realpathSync).mockImplementation((() => {
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  }) as never);
  vi.mocked(lstatSync).mockImplementation(() => {
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  });
  vi.mocked(readdirSync).mockReturnValue([] as never);
});

// An unsigned JWT whose claims the store can read.
const jwtFor = (claims: Record<string, unknown>) =>
  `eyJhbGciOiJFUzI1NiJ9.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

describe("loadTokensFromDisk", () => {
  it("returns tokens from the CLI's plaintext auth without writing the file", () => {
    const futureDate = new Date(Date.now() + 3600_000).toISOString();
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        auth: {
          type: "jwt",
          token: "access-token-1",
          refreshToken: "refresh-token-1",
          expiresAt: futureDate,
        },
      }),
    );

    const result = loadTokensFromDisk();
    expect(result).toEqual({
      accessToken: "access-token-1",
      refreshToken: "refresh-token-1",
      expiresAt: new Date(futureDate).getTime(),
    });

    // Loading must not rewrite the file: the CLI reads only `auth`.
    expect(mockedWriteFileSync).not.toHaveBeenCalled();
  });

  it("returns undefined when file does not exist", () => {
    mockedReadFileSync.mockImplementation(() => {
      throw new Error("ENOENT");
    });

    expect(loadTokensFromDisk()).toBeUndefined();
  });

  it("returns undefined when JSON is invalid", () => {
    mockedReadFileSync.mockReturnValue("not valid json{{{");

    expect(loadTokensFromDisk()).toBeUndefined();
  });

  it("returns undefined when auth section is missing", () => {
    mockedReadFileSync.mockReturnValue(JSON.stringify({ projects: [] }));

    expect(loadTokensFromDisk()).toBeUndefined();
  });

  it("returns undefined when auth type is not jwt", () => {
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        auth: {
          type: "api-key",
          token: "abc",
          refreshToken: "def",
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        },
      }),
    );

    expect(loadTokensFromDisk()).toBeUndefined();
  });

  it("returns undefined when token is missing", () => {
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        auth: {
          type: "jwt",
          token: "",
          refreshToken: "refresh",
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        },
      }),
    );

    expect(loadTokensFromDisk()).toBeUndefined();
  });

  it("returns undefined when refreshToken is missing", () => {
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        auth: {
          type: "jwt",
          token: "access",
          refreshToken: "",
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        },
      }),
    );

    expect(loadTokensFromDisk()).toBeUndefined();
  });

  it("returns undefined when expiresAt is invalid", () => {
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        auth: {
          type: "jwt",
          token: "access",
          refreshToken: "refresh",
          expiresAt: "not-a-date",
        },
      }),
    );

    expect(loadTokensFromDisk()).toBeUndefined();
  });

  it("returns undefined when token has expired", () => {
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        auth: {
          type: "jwt",
          token: "access",
          refreshToken: "refresh",
          expiresAt: new Date(Date.now() - 1000).toISOString(),
        },
      }),
    );

    expect(loadTokensFromDisk()).toBeUndefined();
  });
});

describe("saveTokensToDisk", () => {
  const tokens: OAuthTokens = {
    accessToken: "new-access",
    refreshToken: "new-refresh",
    expiresAt: 1700000000000,
  };

  it("creates config dir and writes encrypted config file", () => {
    // No existing config file
    mockedReadFileSync.mockImplementation(() => {
      throw new Error("ENOENT");
    });

    saveTokensToDisk(tokens);

    expect(mockedMkdirSync).toHaveBeenCalledWith(
      expect.stringContaining(".ulink"),
      { recursive: true },
    );
    // Written to a 0600 temp file, then renamed over config.json.
    expect(mockedWriteFileSync).toHaveBeenCalledWith(
      expect.stringMatching(/\.tmp$/),
      expect.any(String),
      { encoding: "utf-8", mode: 0o600, flag: "wx" },
    );
    expect(mockedRenameSync).toHaveBeenCalledWith(
      mockedWriteFileSync.mock.calls[0][0],
      expect.stringMatching(/config\.json$/),
    );

    const written = JSON.parse(
      mockedWriteFileSync.mock.calls[0][1] as string,
    );
    // Should use encrypted format, NOT plaintext
    expect(written.auth).toBeUndefined();
    expect(written.auth_encrypted).toBeDefined();
    expect(typeof written.auth_encrypted).toBe("string");
    // Encrypted format: base64(iv):base64(tag):base64(ciphertext)
    expect(written.auth_encrypted.split(":")).toHaveLength(3);
    // Should NOT contain plaintext tokens
    expect(written.auth_encrypted).not.toContain("new-access");
    expect(written.auth_encrypted).not.toContain("new-refresh");
  });

  it("merges into existing config preserving other fields", () => {
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({ projects: ["p1"], supabaseUrl: "https://example.com" }),
    );

    saveTokensToDisk(tokens);

    const written = JSON.parse(
      mockedWriteFileSync.mock.calls[0][1] as string,
    );
    expect(written.projects).toEqual(["p1"]);
    expect(written.supabaseUrl).toBe("https://example.com");
    expect(written.auth_encrypted).toBeDefined();
    // Legacy plaintext field should be removed
    expect(written.auth).toBeUndefined();
  });

  it("updates the CLI's plaintext auth in place instead of deleting it", () => {
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        auth: {
          type: "jwt",
          token: "old-access",
          refreshToken: "old-refresh",
          expiresAt: "2026-01-01T00:00:00.000Z",
          user: { email: "dev@example.com", userId: "u-1" },
        },
        auth_encrypted: "stale:stale:stale",
        projects: [{ projectId: "p1", projectName: "P1" }],
        supabaseUrl: "https://example.com",
      }),
    );

    // Same account as the stored user, so `user` is kept.
    const sameUser = jwtFor({ sub: "u-1", email: "dev@example.com" });
    saveTokensToDisk({ ...tokens, accessToken: sameUser });

    const written = JSON.parse(
      mockedWriteFileSync.mock.calls[0][1] as string,
    );
    // Same shape the CLI's AuthConfig.fromJson reads.
    expect(written.auth).toEqual({
      type: "jwt",
      token: sameUser,
      refreshToken: "new-refresh",
      expiresAt: new Date(1700000000000).toISOString(),
      user: { email: "dev@example.com", userId: "u-1" },
    });
    // One copy of the rotating refresh token.
    expect(written.auth_encrypted).toBeUndefined();
    expect(written.projects).toEqual([{ projectId: "p1", projectName: "P1" }]);
    expect(written.supabaseUrl).toBe("https://example.com");
  });

  const cliConfig = (refreshToken: string) =>
    JSON.stringify({
      auth: {
        type: "jwt",
        token: "cli-access",
        refreshToken,
        expiresAt: "2026-01-01T00:00:00.000Z",
        user: { email: "b@example.com", userId: "u-b" },
      },
      projects: [],
    });

  it("updates the CLI's auth after a refresh when it still holds the exchanged refresh token", () => {
    mockedReadFileSync.mockReturnValue(cliConfig("old-refresh"));

    saveTokensToDisk(tokens, "old-refresh");

    const written = JSON.parse(mockedWriteFileSync.mock.calls[0][1] as string);
    expect(written.auth.token).toBe("new-access");
    expect(written.auth.refreshToken).toBe("new-refresh");
    expect(written.auth.user).toEqual({ email: "b@example.com", userId: "u-b" });
  });

  it("does not overwrite the CLI's auth when it holds a different refresh token", () => {
    // The CLI signed in or refreshed while the MCP's refresh was in flight.
    mockedReadFileSync.mockReturnValue(cliConfig("cli-newer-refresh"));

    saveTokensToDisk(tokens, "old-refresh");

    expect(mockedWriteFileSync).not.toHaveBeenCalled();
  });

  it("sets user from the token claims when a sign-in is a different account", () => {
    mockedReadFileSync.mockReturnValue(cliConfig("cli-refresh"));
    const claims = Buffer.from(
      JSON.stringify({ sub: "u-a", email: "a@example.com" }),
    ).toString("base64url");
    const signIn: OAuthTokens = {
      accessToken: `eyJhbGciOiJFUzI1NiJ9.${claims}.sig`,
      refreshToken: "a-refresh",
      expiresAt: 1700000000000,
    };

    saveTokensToDisk(signIn);

    const written = JSON.parse(mockedWriteFileSync.mock.calls[0][1] as string);
    expect(written.auth.token).toBe(signIn.accessToken);
    expect(written.auth.refreshToken).toBe("a-refresh");
    // Same shape as the CLI's UserInfo (email, userId).
    expect(written.auth.user).toEqual({ email: "a@example.com", userId: "u-a" });
  });

  it("leaves a CLI API-key auth untouched and writes auth_encrypted", () => {
    const apiKeyAuth = { type: "apiKey", apiKey: "ulk_cli_key" };
    mockedReadFileSync.mockReturnValue(JSON.stringify({ auth: apiKeyAuth }));

    saveTokensToDisk(tokens);

    const written = JSON.parse(
      mockedWriteFileSync.mock.calls[0][1] as string,
    );
    expect(written.auth).toEqual(apiKeyAuth);
    expect(written.auth_encrypted).toBeDefined();
  });

  it("handles write errors gracefully by logging to stderr", () => {
    mockedReadFileSync.mockImplementation(() => {
      throw new Error("ENOENT");
    });
    mockedMkdirSync.mockImplementation(() => {
      throw new Error("EACCES");
    });

    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    saveTokensToDisk(tokens);
    expect(spy).toHaveBeenCalledWith(
      "Failed to save tokens to disk:",
      expect.any(Error),
    );
  });

  it("handles invalid existing config file gracefully", () => {
    mockedReadFileSync.mockReturnValue("not valid json");

    saveTokensToDisk(tokens);

    // Should still write successfully with encrypted auth
    const written = JSON.parse(
      mockedWriteFileSync.mock.calls[0][1] as string,
    );
    expect(written.auth_encrypted).toBeDefined();
    expect(written.auth).toBeUndefined();
  });
});

describe("CLI plaintext session round-trip", () => {
  it("keeps auth across load then save, and loads the refreshed tokens", () => {
    const future = new Date(Date.now() + 3600_000).toISOString();
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        auth: {
          type: "jwt",
          token: "cli-access",
          refreshToken: "cli-refresh",
          expiresAt: future,
          user: { email: "dev@example.com", userId: "u-1" },
        },
        projects: [],
      }),
    );

    expect(loadTokensFromDisk()?.accessToken).toBe("cli-access");
    expect(mockedWriteFileSync).not.toHaveBeenCalled();

    const refreshed: OAuthTokens = {
      accessToken: jwtFor({ sub: "u-1", email: "dev@example.com" }),
      refreshToken: "mcp-refresh",
      expiresAt: Date.now() + 7200_000,
    };
    saveTokensToDisk(refreshed);

    const savedContent = mockedWriteFileSync.mock.calls[0][1] as string;
    const written = JSON.parse(savedContent);
    expect(written.auth.type).toBe("jwt");
    expect(written.auth.user).toEqual({ email: "dev@example.com", userId: "u-1" });
    expect(written.auth.token).toBe(refreshed.accessToken);

    mockedReadFileSync.mockReturnValue(savedContent);
    expect(loadTokensFromDisk()).toEqual(refreshed);
  });
});

describe("Encrypted token round-trip", () => {
  it("can load tokens that were saved in encrypted format", () => {
    // First save — capture what gets written
    mockedReadFileSync.mockImplementation(() => {
      throw new Error("ENOENT");
    });

    const tokens: OAuthTokens = {
      accessToken: "roundtrip-access",
      refreshToken: "roundtrip-refresh",
      expiresAt: Date.now() + 3600_000,
    };

    saveTokensToDisk(tokens);

    // Now mock readFileSync to return what was written
    const savedContent = mockedWriteFileSync.mock.calls[0][1] as string;
    mockedReadFileSync.mockReturnValue(savedContent);

    const loaded = loadTokensFromDisk();
    expect(loaded).toBeDefined();
    expect(loaded!.accessToken).toBe("roundtrip-access");
    expect(loaded!.refreshToken).toBe("roundtrip-refresh");
  });
});

describe("writeConfigAtomic failure handling", () => {
  const tokens: OAuthTokens = { accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3600_000 };
  const errno = (code: string) => Object.assign(new Error(code), { code });
  const realPlatform = process.platform;
  const setPlatform = (value: string) => Object.defineProperty(process, "platform", { value });

  beforeEach(() => {
    mockedReadFileSync.mockImplementation(() => {
      throw errno("ENOENT");
    });
  });

  afterEach(() => {
    setPlatform(realPlatform);
  });

  it("on Windows, retries a rename that fails with EPERM or EBUSY, then succeeds", () => {
    setPlatform("win32");
    mockedRenameSync
      .mockImplementationOnce(() => {
        throw errno("EPERM");
      })
      .mockImplementationOnce(() => {
        throw errno("EBUSY");
      });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});

    saveTokensToDisk(tokens);

    expect(mockedRenameSync).toHaveBeenCalledTimes(3);
    expect(spy).not.toHaveBeenCalled();
    expect(mockedUnlinkSync).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("on Windows, gives up after the retries, logs once, and removes the temp file", () => {
    setPlatform("win32");
    mockedRenameSync.mockImplementation(() => {
      throw errno("EPERM");
    });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});

    saveTokensToDisk(tokens);

    expect(mockedRenameSync).toHaveBeenCalledTimes(6);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith("Failed to save tokens to disk:", expect.objectContaining({ code: "EPERM" }));
    expect(mockedUnlinkSync).toHaveBeenCalledTimes(1);
    expect(mockedUnlinkSync.mock.calls[0][0]).toBe(mockedRenameSync.mock.calls[0][0]);
    spy.mockRestore();
  });

  it("does not retry a failed rename on other platforms", () => {
    setPlatform("linux");
    mockedRenameSync.mockImplementation(() => {
      throw errno("EPERM");
    });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});

    saveTokensToDisk(tokens);

    expect(mockedRenameSync).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it("does not unlink the temp path when creating it fails with EEXIST", () => {
    mockedWriteFileSync.mockImplementation(() => {
      throw errno("EEXIST");
    });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});

    saveTokensToDisk(tokens);

    expect(mockedRenameSync).not.toHaveBeenCalled();
    expect(mockedUnlinkSync).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
