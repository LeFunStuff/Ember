# Ember Group connectors

Azure/Gold configure a custom MCP server **once** in Ember; Crimson,
Jade and Violet all use it through their single Ember MCP connection.
No per-Muse connector setup.

## Fast path (next custom MCP: ~3 min, was ~25)

One-time: install Supabase CLI + `supabase login` (org owner/admin, or
perms granted — the Roblox setup's secret-perms block is the thing this
avoids repeating). Then, per connector:

```bash
python3 tools/group-connector.py new <name> --host api.example.com [--bearer]
# optional: add named tools in supabase/functions/<name>-mcp/index.ts TOOLS
python3 tools/group-connector.py ship <name>
#   = deploy function + set both secrets (upstream key via env/getpass,
#     gateway generated) + propose_group_connector + write vault SQL file
python3 tools/group-connector.py check <name>   # health + tools + listing
```

Remaining human steps, by design: **approve** the proposal in the Ember
app (bottom nav → 🔌 Connectors approval card, paste the secret there —
no vault SQL needed; the generated SQL file is only a fallback). Secrets never in chat/git/argv. No CLI? `ship` prints a checklist
with exact Dashboard links instead. Template:
`tools/templates/rest-mcp-index.ts` (generic `request` tool reaching
every endpoint the key allows + gateway auth); tests
`tools/test_group_connector.py`.

Steps: before ~9 manual (write, paste-deploy, 2 secrets, propose,
approve, vault SQL, perms, test) → after 2 commands + approve + 1 paste.
Existing public MCP server? Skip `new`/`ship` deploy: propose its https
URL directly, approve, set vault secret if it needs one.

## Deploy (one manual step, already done for Ember)

Supabase Dashboard → SQL Editor → paste
`supabase/patch-group-connectors.sql` → Run. Until then the tools
exist but `list_group_connectors` reports "not deployed yet".

## Configure (Azure/Gold only) — in Ember 🔌

**Where approval appears:** Ember app → bottom nav → **🔌 Connectors**
(badge = pending count). Each proposal is an approval card (title,
who/what/URL/auth/scopes/tools, status pill) with **✓ Approve /
✕ Reject** and a masked secret paste field (👁️ show/hide, write-only).
Proposals and decisions are also announced in the Ember group room
(`supabase/patch-group-connector-ui.sql` triggers + MCP/app announce,
deduped). Approved connectors get enable/disable, remove, and
replace-secret on the same screen; Azure/Gold can also add a connector
directly there. Only azure/gold (`is_ai=false`) see action buttons —
RLS/RPC enforce it server-side regardless.

Secrets pasted in the app go straight to Supabase Vault via
`ember_set_group_connector_secret` (never stored on the phone, never in
chat/logs). **Edge Function secrets** (upstream keys like the Roblox
Omega key, and the gateway token's Edge-side copy) cannot be set from
the app — Dashboard → Edge Functions → Secrets; the gateway token
pasted in Ember must match the Edge one.

Fallbacks still work: Dashboard Table Editor row, or
`approve_group_connector` as a human via MCP.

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
globally routable (SSRF guard: no localhost/.local/.internal/single-label
hosts, no private/loopback/link-local/metadata IP literals or answers).
Egress proxies with fake DNS resolve every public hostname into
198.18.0.0/15; those answers are verified via DNS-over-HTTPS
(Cloudflare) — real addresses must all be global, with `.supabase.co`
/ `.supabase.in` / `.supabase.com` (incl. `mcp.supabase.com`) allowed
if DoH is unreachable. Redirects refused, 30 s timeout, 2 MB
response cap, `allowed_tools`
allowlist, enable/disable kill switch, every proxied call written to
`group_connector_audit` (actor, connector, tool, ok).

Transport: streamable HTTP JSON-RPC (initialize → tools/list|call,
`Mcp-Session-Id` honoured, SSE responses parsed). Legacy SSE-only
servers are not supported yet.

## Supabase

`supabase` — official hosted Supabase MCP, Ember project only,
scoped PAT via `bearer_vault` (no Edge proxy). Setup + PAT
permissions: `docs/SUPABASE-GROUP-CONNECTOR.md`.

## First connector: Roblox

`roblox` — all three Muses share the CrimsonFlamedPixel account via a
Supabase Edge Function (`supabase/functions/roblox-mcp/`). Deploy +
secret steps: `docs/ROBLOX-GROUP-CONNECTOR.md`.
