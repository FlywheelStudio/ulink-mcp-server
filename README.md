# Ulinkly MCP Server

> Connect your [Ulinkly](https://ulink.ly) deep linking projects to Claude Code, Cursor, Windsurf, and other AI assistants.

[![FlywheelStudio/ulink-mcp-server MCP server](https://glama.ai/mcp/servers/FlywheelStudio/ulink-mcp-server/badges/score.svg)](https://glama.ai/mcp/servers/FlywheelStudio/ulink-mcp-server)

The [Model Context Protocol](https://modelcontextprotocol.io/introduction) (MCP) standardizes how Large Language Models (LLMs) talk to external services like Ulinkly. It connects AI assistants directly with your Ulinkly account and allows them to perform tasks like managing projects, creating smart links, configuring domains, and more. See the [full list of tools](#tools).

## Setup

### 1. Install the MCP server

Choose your MCP client and run the corresponding command:

**Claude Code:**

```bash
claude mcp add ulink -- npx -y @ulinkly/mcp-server@latest
```

**Cursor:**

Open **Settings > MCP > Add new MCP server**, or add to `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "ulink": {
      "command": "npx",
      "args": ["-y", "@ulinkly/mcp-server@latest"]
    }
  }
}
```

**Windsurf:**

Open **Settings > MCP > Add new MCP server**, or add to `~/.codeium/windsurf/mcp_config.json`:

```json
{
  "mcpServers": {
    "ulink": {
      "command": "npx",
      "args": ["-y", "@ulinkly/mcp-server@latest"]
    }
  }
}
```

If you don't see your MCP client listed above, check your client's MCP documentation and use the following server command:

```
npx -y @ulinkly/mcp-server@latest
```

### 2. Authenticate

The MCP server shares authentication with the [Ulinkly CLI](https://github.com/ulinkly/ulink-cli). If you've already logged in via `ulink login`, the MCP server will use those tokens automatically — no extra login needed.

Otherwise, your MCP client will open a browser window for authentication on first use. Tokens are saved to `~/.ulink/config.json` and shared with the CLI. The session persists and tokens refresh automatically.

#### API Key (alternative)

An API key covers SDK routes only (`/sdk/*`, such as SDK link creation) and CLI verification. Project, link, domain, API key and account tools need a signed-in session; when both are present, the MCP server uses the sign-in for those tools. To set a key:

**Claude Code:**

```bash
claude mcp add ulink -e ULINK_API_KEY=your-api-key -- npx -y @ulinkly/mcp-server@latest
```

**Manual config:**

```json
{
  "mcpServers": {
    "ulink": {
      "command": "npx",
      "args": ["-y", "@ulinkly/mcp-server@latest"],
      "env": {
        "ULINK_API_KEY": "your-api-key"
      }
    }
  }
}
```

You can generate an API key from the Ulinkly dashboard under **Project Settings > API Keys**, or by using the `create_api_key` tool.

### 3. Start building

Once connected, your AI assistant can manage your Ulinkly projects directly. Try asking it to:

- "List my Ulinkly projects"
- "Create a new smart link for my app"
- "Show click analytics for my latest link"
- "Add a custom domain to my project"

## Tools

The following Ulinkly tools are available to the LLM, organized by category.

#### Project Management

- `list_projects`: Lists all Ulinkly projects owned by or shared with the authenticated user.
- `get_project`: Gets detailed information about a specific project, including configuration and membership.
- `create_project`: Creates a new project with a name and default fallback URL.
- `update_project`: Updates the name or default URL of an existing project.
- `configure_project`: Sets platform-specific configuration (iOS bundle ID, Android package name, deeplink schemas, SHA-256 fingerprints).

#### Link Management

- `create_link`: Creates a unified or dynamic smart link with platform-specific URLs, parameters, and metadata. Supports `allowQueryPassthrough` (see below).
- `list_links`: Lists all links in a project with pagination.
- `get_link`: Gets detailed information about a specific link.
- `update_link`: Updates a link's URLs, parameters, or metadata. Supports `allowQueryPassthrough` (see below).
- `delete_link`: Permanently deletes a link. This is irreversible.
- `get_link_analytics`: Gets click analytics for a link, including total clicks and breakdowns by platform, country, and referrer.

##### Query Passthrough

Both `create_link` and `update_link` accept an `allowQueryPassthrough` boolean field (default: `false`). When enabled, query parameters appended to the link URL at click time (e.g. `https://go.example.com/abc?orderId=123&ref=email`) are merged into the resolved link's `parameters` and **override** any stored parameter with the same key. Parameter values always arrive as strings. The feature works on both immediate app open and after a deferred install — no SDK change is required.

Validation rules for passthrough parameters: keys must match `[A-Za-z0-9_-]{1,64}`, a maximum of 25 parameters are allowed, each value must be ≤ 1 024 characters, the total payload must be ≤ 4 KB, and the key `debug` is reserved.

#### Domain Management

- `list_domains`: Lists all domains (shared and custom) associated with a project.
- `add_domain`: Adds a custom domain to a project. Requires DNS configuration and verification.
- `verify_domain`: Triggers DNS verification for a custom domain.
- `delete_domain`: Removes a custom domain from a project. Links using this domain will stop working.

#### API Keys

- `list_api_keys`: Lists all API keys for a project (metadata only, not the key value), with each key's scope and last-used time when the API provides them.
- `create_api_key`: Creates a new API key. The full key is only returned once — store it securely. Pass `sdkOnly: true` for a key embedded in a shipped mobile app; the default is full scope (SDK and links).
- `revoke_api_key`: Permanently revokes an API key. Applications using this key will immediately lose access.

#### Account & Billing

- `get_subscription`: Gets a project's subscription plan, status, and renewal date. Accepts an optional `projectId`.
- `list_plans`: Lists all available subscription plans with pricing and limits. Accepts an optional `billingPeriod` (monthly/yearly).
- `get_usage`: Gets a project's usage statistics for the current billing period (clicks, links, API calls). Accepts an optional `projectId`.

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `ULINK_API_KEY` | — | API key for SDK routes only; management tools still need sign-in |

## Requirements

- Node.js 18 or later

## Resources

- [**Ulinkly Documentation**](https://docs.ulink.ly): Learn more about Ulinkly's deep linking platform.
- [**AI-assisted setup**](https://docs.ulink.ly/getting-started/ai-setup): Use this server with the Ulinkly setup skill and CLI.
- [**Migrating from Firebase Dynamic Links**](https://ulink.ly/migrate/firebase-dynamic-links): Move FDL links and app config to Ulinkly.
- [**Model Context Protocol**](https://modelcontextprotocol.io/introduction): Learn more about MCP and its capabilities.

## License

MIT
