import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { apiRequest } from "../client/ulink-api.js";

const SCOPE_LABELS: Record<string, string> = {
  "links,sdk": "Full (SDK and links)",
  sdk: "SDK only",
  links: "Links only",
};

/** Human label for a key's scopes, or undefined when the API sent none. */
export function scopeLabel(scopes: unknown): string | undefined {
  if (!Array.isArray(scopes) || scopes.length === 0) return undefined;
  const key = [...new Set(scopes.map(String))].sort().join(",");
  return SCOPE_LABELS[key] ?? scopes.join(", ");
}

/**
 * Adds a readable `scope` label to each key that carries `scopes`. Older API
 * builds send neither `scopes` nor `lastUsedAt`; those keys pass through as is.
 */
function withScopeLabel(item: unknown): unknown {
  if (!item || typeof item !== "object" || Array.isArray(item)) return item;
  const label = scopeLabel((item as Record<string, unknown>).scopes);
  return label ? { ...item, scope: label } : item;
}

function withScopeLabels(data: unknown): unknown {
  return Array.isArray(data) ? data.map(withScopeLabel) : withScopeLabel(data);
}

const SDK_ONLY_NOT_CONFIRMED =
  "Warning: sdkOnly was requested but the server did not confirm an SDK-only scope. " +
  "This API version may not support key scopes, so treat this key as full scope " +
  "(SDK and links); revoke it if a full-scope key must not ship in the app.";

export function registerApiKeyTools(server: McpServer): void {
  // -----------------------------------------------------------------------
  // list_api_keys
  // -----------------------------------------------------------------------
  server.registerTool(
    "list_api_keys",
    {
      title: "List API Keys",
      description:
        "List all API keys for a Ulinkly project. API keys are used for server-side and SDK authentication. Returns key metadata (name, creation date, and when the server provides them, scope and lastUsedAt) but never the full key value. lastUsedAt is null when the key has not been used since usage tracking started.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        projectId: z.string().uuid().describe("The project whose API keys to list"),
      },
    },
    async ({ projectId }) => {
      try {
        const data = await apiRequest(
          "GET",
          `/api-keys?projectId=${encodeURIComponent(projectId)}`,
        );
        return {
          content: [
            { type: "text", text: JSON.stringify(withScopeLabels(data), null, 2) },
          ],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        };
      }
    },
  );

  // -----------------------------------------------------------------------
  // create_api_key
  // -----------------------------------------------------------------------
  server.registerTool(
    "create_api_key",
    {
      title: "Create API Key",
      description:
        "Create a new API key for a Ulinkly project. The full key value is only returned once in the response and cannot be retrieved again. Store it securely. " +
        "By default the key has full scope (SDK and links). Set sdkOnly to true for a key that will be embedded in a shipped mobile app (iOS, Android, Flutter, React Native SDK config): " +
        "an SDK-only key is for the SDK endpoints, not for creating or managing links. " +
        "Use the default full scope for server-side keys that create or manage links. Scope is fixed at creation; to change it, create a new key and revoke the old one.",
      inputSchema: {
        projectId: z.string().uuid().describe("The project to create the API key for"),
        name: z.string().describe("A descriptive name for the API key (e.g. 'Production Server')"),
        sdkOnly: z
          .boolean()
          .optional()
          .describe(
            "true for a key embedded in a shipped mobile app (SDK endpoints only). Omit or false for a full-scope key (SDK and links), e.g. for a backend server.",
          ),
      },
    },
    async ({ projectId, name, sdkOnly }) => {
      try {
        // Send scopes only when non-default, so API builds that predate
        // scopes (and may reject unknown body fields) keep working.
        const body: { name: string; scopes?: string[] } = { name };
        if (sdkOnly === true) body.scopes = ["sdk"];
        const data = await apiRequest(
          "POST",
          `/api-keys?projectId=${encodeURIComponent(projectId)}`,
          body,
        );
        const content = [
          { type: "text" as const, text: JSON.stringify(withScopeLabels(data), null, 2) },
        ];
        if (sdkOnly === true) {
          const scopes = (data as { scopes?: unknown } | null)?.scopes;
          const confirmed =
            Array.isArray(scopes) && scopes.length === 1 && scopes[0] === "sdk";
          if (!confirmed) content.push({ type: "text", text: SDK_ONLY_NOT_CONFIRMED });
        }
        return { content };
      } catch (err) {
        return {
          content: [{ type: "text", text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        };
      }
    },
  );

  // -----------------------------------------------------------------------
  // revoke_api_key
  // -----------------------------------------------------------------------
  server.registerTool(
    "revoke_api_key",
    {
      title: "Revoke API Key",
      description:
        "Permanently revoke an API key. Any applications using this key will immediately lose access. This action cannot be undone.",
      annotations: { destructiveHint: true },
      inputSchema: {
        apiKeyId: z.string().uuid().describe("The unique identifier of the API key to revoke"),
      },
    },
    async ({ apiKeyId }) => {
      try {
        await apiRequest("DELETE", `/api-keys/${apiKeyId}`);
        return {
          content: [
            {
              type: "text",
              text: `Successfully revoked API key ${apiKeyId}`,
            },
          ],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        };
      }
    },
  );
}
