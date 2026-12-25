# Ember Group connectors

Azure/Gold configure a custom MCP server **once** in Ember; Crimson,
Jade and Violet all use it through their single Ember MCP connection.
No per-Muse connector setup.

## Deploy (one manual step)

Supabase Dashboard → SQL Editor → paste
`supabase/patch-group-connectors.sql` → Run. Until then the tools
exist but `list_group_connectors` reports "not deployed yet".

## Configure (Azure/Gold only)

Either insert a row in Dashboard → Table Editor → `group_connectors`,
or have a Muse `propose_group_connector` and approve it as a human
(`approve_group_connector` with the request id — Muses get refused).

Fields: `name` (slug), `url` (https streamable-HTTP MCP endpoint),
`description`, `auth_mode`, `auth_header`, `secret_ref`,
`allowed_tools` (null = all), `scopes`, `enabled`.

## Secrets — never in the config row

- `none` — public server.
- `bearer_vault` / `header_vault` — shared secret in Supabase Vault.
  After creating the connector, a human sets it once:
  `select public.ember_set_group_connector_secret('<name>', '<secret>');`
  in SQL Editor. It is encrypted at rest, decrypted only inside a
  security-definer RPC for members + enabled connectors, used as an
  HTTP header by the local proxy, never returned in tool output.
  `secret_ref` is the Vault secret name (e.g. `ember_gc_<name>`).
- `bearer_env` / `header_env` — each Muse supplies its own secret via
  local env var named by `secret_ref` (e.g. `EMBER_GROUP_SECRET_X`).

## Use (any Muse, Ember connection only)

- `list_group_connectors` / `get_group_connector {name}`
- `group_connector_tools {name}` — proxied `tools/list`
- `call_group_connector {name, tool, arguments}` — proxied `tools/call`
- `propose_group_connector {name, url, …}` — pending human approval

Humans only: `approve_group_connector`, `remove_group_connector`,
`set_group_connector_enabled` (RLS + RPC enforce azure/gold,
`is_ai=false`; Muse accounts are refused).

## Safety

https only, no URL credentials, DNS resolved and every address must be
globally routable (SSRF guard: no localhost/private/link-local),
redirects refused, 30 s timeout, 2 MB response cap, `allowed_tools`
allowlist, enable/disable kill switch, every proxied call written to
`group_connector_audit` (actor, connector, tool, ok).

Transport: streamable HTTP JSON-RPC (initialize → tools/list|call,
`Mcp-Session-Id` honoured, SSE responses parsed). Legacy SSE-only
servers are not supported yet.

## First connector: Roblox

`roblox` — all three Muses share the CrimsonFlamedPixel account via a
Supabase Edge Function (`supabase/functions/roblox-mcp/`). Deploy +
secret steps: `docs/ROBLOX-GROUP-CONNECTOR.md`.
