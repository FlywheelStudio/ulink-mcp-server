import { AsyncLocalStorage } from "node:async_hooks";
import { getApiKey } from "../auth/api-key.js";
import { refreshAccessToken, type OAuthTokens } from "../auth/oauth.js";
import {
  loadTokensFromDisk,
  loadRefreshTokenFromDisk,
  saveTokensToDisk,
} from "../auth/token-store.js";

// Shown when a data tool is used without valid credentials. Data tools never
// launch the browser flow themselves — the `authenticate` tool is the single
// interactive entry point — so this message routes the model there.
const NOT_AUTHENTICATED_MESSAGE =
  "Not authenticated. Call the 'authenticate' tool to sign in (it opens a browser, or returns a sign-in URL when a browser cannot be opened), then retry.";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const API_BASE = process.env.ULINK_API_URL ?? "https://api.ulink.ly";

if (!API_BASE.startsWith("https://")) {
  throw new Error(
    "ULINK_API_URL must use HTTPS to protect credentials in transit",
  );
}

const TOKEN_REFRESH_BUFFER_MS = 30 * 1000; // refresh 30 s before expiry

// ---------------------------------------------------------------------------
// Client-side rate limiter — sliding window
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX = 30; // max requests per window
const RATE_LIMIT_WINDOW_MS = 10_000; // 10-second window
const requestTimestamps: number[] = [];

function enforceRateLimit(): void {
  const now = Date.now();
  // Remove timestamps outside the window
  while (requestTimestamps.length > 0 && requestTimestamps[0] <= now - RATE_LIMIT_WINDOW_MS) {
    requestTimestamps.shift();
  }
  if (requestTimestamps.length >= RATE_LIMIT_MAX) {
    throw new ApiError(
      429,
      `Client rate limit reached (${RATE_LIMIT_MAX} requests per ${RATE_LIMIT_WINDOW_MS / 1000}s). Please slow down.`,
    );
  }
  requestTimestamps.push(now);
}

// ---------------------------------------------------------------------------
// Error type
// ---------------------------------------------------------------------------

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

// ---------------------------------------------------------------------------
// Token state
// ---------------------------------------------------------------------------

let oauthTokens: OAuthTokens | undefined;

// ---------------------------------------------------------------------------
// Route auth classes
// ---------------------------------------------------------------------------
//
// The API accepts an API key (x-app-key) on very few routes. Everything the
// management tools call (projects, links, domains, api-keys, subscriptions,
// onboarding) sits behind JwtAuthGuard and rejects a key with 401. Sources in
// ulink_app apps/api/src:
//   - modules/sdk-links/sdk-links.controller.ts: @Controller('sdk'), every
//     route behind ApiKeyGuard (key only, a JWT is rejected).
//   - modules/onboarding/onboarding.controller.ts: POST
//     projects/:projectId/onboarding/cli-verification behind JwtOrApiKeyGuard.
//   - modules/subscriptions/subscriptions.controller.ts: GET plans is @Public().

export type RouteAuth = "api_key" | "jwt_or_api_key" | "public" | "jwt";

export function routeAuth(method: string, path: string): RouteAuth {
  const pathname = path.split("?")[0];
  const verb = method.toUpperCase();
  if (pathname === "/sdk" || pathname.startsWith("/sdk/")) return "api_key";
  if (
    verb === "POST" &&
    /^\/projects\/[^/]+\/onboarding\/cli-verification$/.test(pathname)
  ) {
    return "jwt_or_api_key";
  }
  if (verb === "GET" && pathname === "/subscriptions/plans") return "public";
  return "jwt";
}

// ---------------------------------------------------------------------------
// Tool context — lets errors name the tool that made the request
// ---------------------------------------------------------------------------

const toolContext = new AsyncLocalStorage<{ tool: string }>();

type ToolRegistrar = {
  registerTool: (...args: any[]) => unknown;
};

/**
 * Wrap server.registerTool so every tool handler runs with its tool name in
 * scope. apiRequest reads it to name the tool in sign-in errors.
 */
export function trackToolNames<S extends ToolRegistrar>(server: S): S {
  const original = server.registerTool.bind(server);
  server.registerTool = (...args: any[]) => {
    const name = args[0];
    const last = args.length - 1;
    const handler = args[last];
    if (typeof name === "string" && typeof handler === "function") {
      args[last] = (...handlerArgs: unknown[]) =>
        toolContext.run({ tool: name }, () => handler(...handlerArgs));
    }
    return original(...args);
  };
  return server;
}

function signInRequiredMessage(): string {
  const tool = toolContext.getStore()?.tool;
  const subject = tool ? `The '${tool}' tool` : "This request";
  return (
    `${subject} needs a signed-in Ulinkly account. ULINK_API_KEY only works for SDK routes ` +
    "(/sdk/*) and CLI verification; it cannot manage projects, links, domains, API keys or billing. " +
    "Call the 'authenticate' tool to sign in, then retry."
  );
}

// ---------------------------------------------------------------------------
// Auth helper
// ---------------------------------------------------------------------------

type AuthHeader = { header: string; value: string } | null;

/**
 * Returns cached OAuth tokens, refreshing them when close to expiry. Returns
 * undefined when the user is not signed in or the refresh failed. Never
 * launches the browser flow: sign-in is the `authenticate` tool's job.
 */
async function getOAuthTokens(): Promise<OAuthTokens | undefined> {
  if (!oauthTokens) {
    oauthTokens = loadTokensFromDisk();
  }
  if (!oauthTokens) return undefined;

  if (oauthTokens.expiresAt - Date.now() < TOKEN_REFRESH_BUFFER_MS) {
    // The CLI shares this session and may have refreshed or signed in since
    // the cache was filled. Prefer what is on disk, so a stale cached session
    // never overwrites a newer one and an already-rotated refresh token is
    // never reused.
    const disk = loadTokensFromDisk();
    if (disk && disk.accessToken !== oauthTokens.accessToken) {
      oauthTokens = disk;
      if (oauthTokens.expiresAt - Date.now() >= TOKEN_REFRESH_BUFFER_MS) {
        return oauthTokens;
      }
    }
    // Disk refresh token first; the cached one only when disk has no session
    // (for example after `ulink logout`).
    const refreshToken = loadRefreshTokenFromDisk() ?? oauthTokens.refreshToken;
    try {
      oauthTokens = await refreshAccessToken(refreshToken);
      saveTokensToDisk(oauthTokens, refreshToken);
    } catch {
      // Refresh failed — require an explicit re-authentication.
      oauthTokens = undefined;
    }
  }
  return oauthTokens;
}

function bearer(tokens: OAuthTokens): AuthHeader {
  return { header: "Authorization", value: `Bearer ${tokens.accessToken}` };
}

async function ensureAuth(method: string, path: string): Promise<AuthHeader> {
  const apiKey = getApiKey();
  const kind = routeAuth(method, path);

  // Key-only routes (ApiKeyGuard) reject a JWT, so only the key works there.
  if (kind === "api_key") {
    if (apiKey) return { header: "x-app-key", value: apiKey };
    throw new Error(
      "This request needs an API key. Set ULINK_API_KEY to a project API key, then retry.",
    );
  }

  // Every other route: prefer the signed-in user's token.
  const tokens = await getOAuthTokens();
  if (tokens) return bearer(tokens);

  if (kind === "jwt_or_api_key" && apiKey) {
    return { header: "x-app-key", value: apiKey };
  }
  if (kind === "public" && apiKey) {
    // Public route: no credentials needed, and the key is not sent.
    return null;
  }
  if (kind === "jwt" && apiKey) {
    // Never send the key to a JWT-only route: it is rejected with a bare 401.
    throw new Error(signInRequiredMessage());
  }
  throw new Error(NOT_AUTHENTICATED_MESSAGE);
}

// ---------------------------------------------------------------------------
// Generic API request
// ---------------------------------------------------------------------------

export async function apiRequest<T>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  enforceRateLimit();

  const auth = await ensureAuth(method, path);

  const headers: Record<string, string> = {
    "X-ULink-Source": "mcp_server",
  };
  if (auth) {
    headers[auth.header] = auth.value;
  }

  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  // 204 No Content
  if (res.status === 204) {
    return undefined as T;
  }

  if (!res.ok) {
    // Per-status fallbacks, used when the server sends no usable message.
    // These are safe hints, not the authoritative reason for the failure.
    const fallbacks: Record<number, string> = {
      400: "Bad request",
      401: "Authentication failed — re-run the 'authenticate' tool to sign in again",
      403: "Access denied — your account doesn't have permission for this resource",
      404: "Resource not found",
      409: "Conflict — the resource already exists",
      422: "Validation failed",
      429: "Too many requests — please slow down",
    };

    // Read the server's own message when present. NestJS sends `message` as a
    // string, or an array of strings for validation errors.
    let serverMessage: string | undefined;
    try {
      const errorBody = (await res.json()) as { message?: unknown };
      if (Array.isArray(errorBody?.message)) {
        serverMessage = errorBody.message
          .filter((m): m is string => typeof m === "string")
          .join("; ");
      } else if (typeof errorBody?.message === "string") {
        serverMessage = errorBody.message;
      }
      if (serverMessage !== undefined && serverMessage.trim() === "") {
        serverMessage = undefined;
      }
    } catch {
      // non-JSON body — fall back to the safe message
    }

    // Surface the server's message only for request-shape errors (400 bad
    // request, 409 conflict, 422 validation) — these describe the caller's own
    // input, so they are actionable and don't leak backend internals. Auth,
    // not-found, rate-limit and 5xx stay generic so we never relay details like
    // table names, user ids, or stack traces. Either way the HTTP status is
    // always appended, so a real cause is never hidden behind a blanket
    // "Authentication failed" (which previously masked 400/403/404/5xx alike).
    //
    // 409 is the sharpest edge here: a NestJS ConflictException usually carries
    // a clean "already exists" message, but if the API ever lets a raw Postgres
    // driver string through (e.g. `duplicate key value violates unique
    // constraint "users_email_key"`) this would relay the constraint/table name.
    // That is an upstream API-hygiene concern the client can't detect; keep
    // conflict messages human-authored on the API side.
    const revealServerMessage = new Set([400, 409, 422]);
    const base =
      revealServerMessage.has(res.status) && serverMessage
        ? serverMessage
        : (fallbacks[res.status] ?? "Request failed");

    throw new ApiError(res.status, `${base} (HTTP ${res.status})`);
  }

  return (await res.json()) as T;
}
