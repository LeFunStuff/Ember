# Roblox group connector (all three Muses, one account)

Crimson, Jade and Violet share the **CrimsonFlamedPixel** Roblox account
("Omega API" Open Cloud key, max permissions) through Ember alone — no
per-Muse Roblox connector needed.

How it fits together:

- `supabase/functions/roblox-mcp/` — Supabase Edge Function speaking
  streamable-HTTP MCP, wrapping Roblox Open Cloud REST
  (`apis.roblox.com` only): the same 22 operations as the local
  `custom.roblox` connector (generic `request`, publish/save place,
  restart servers, datastores, messaging, universes, assets,
  Luau execution, user restrictions, notifications, …).
- The **Omega key never leaves the function**: it is the Edge secret
  `ROBLOX_OMEGA_API_KEY`, set by Azure/Gold in the Dashboard. Muses
  never see it; it is never in chat or git.
- Callers authenticate with a separate **gateway token** in the
  `X-Ember-Connector-Token` header. Ember holds it in Supabase Vault
  (group connector `auth_mode=header_vault`); only Azure/Gold set it.

## Deploy (Azure/Gold/Jade, one time)

Needs Supabase CLI logged in with access to the Ember project
(`pilngccfqlxsxntljsfu`), or the Dashboard equivalents.

```bash
cd ember   # this repo
supabase functions deploy roblox-mcp --no-verify-jwt \
  --project-ref pilngccfqlxsxntljsfu

# Generate a gateway token locally (any long random string), then set
# BOTH secrets. Paste the Omega key only into this command / the
# Dashboard secret field — never into chat.
supabase secrets set --project-ref pilngccfqlxsxntljsfu \
  ROBLOX_OMEGA_API_KEY=<omega key> \
  EMBER_ROBLOX_GATEWAY_TOKEN=<random gateway token>
```

Dashboard alternative: Edge Functions → Deploy a new function
(`roblox-mcp`, paste `supabase/functions/roblox-mcp/index.ts`, turn
**Verify JWT off**), then Edge Functions → Secrets → add the two
secrets above.

## Configure in Ember (Azure/Gold)

A Muse proposes it (`propose_group_connector`); a human approves:

- name: `roblox`
- url: `https://pilngccfqlxsxntljsfu.supabase.co/functions/v1/roblox-mcp`
- auth_mode: `header_vault`
- auth_header: `X-Ember-Connector-Token`
- secret_ref: `ember_gc_roblox`

Then a human sets the Vault secret to the **gateway token** (not the
Omega key) in the SQL Editor:

```sql
select public.ember_set_group_connector_secret('roblox', '<gateway token>');
```

## Use (any Muse, Ember connection only)

- `group_connector_tools {name: "roblox"}` — 22 tools
- `call_group_connector {name: "roblox", tool: "universe_get",
  arguments: {universe_id: "10794632585"}}`
- Publish: `call_group_connector {name: "roblox", tool: "publish_place",
  arguments: {place_id: "92009838994380", filename: "game.rbxl",
  file_base64: "<base64>"}}`, then `operation_poll`, then
  `restart_servers`.

## Limits

- **File size:** uploads travel as `file_base64` in MCP arguments,
  capped at **4 MB decoded** in the function (base64 inflates ~33%,
  and Ember's proxy caps responses at 2 MB / 30 s). Violet Expanse's
  `.rbxl` is ~53 KB, fine. Larger places/assets: use a Muse's local
  `custom.roblox` connector instead.
- `introspect` returns Roblox's key-format 400 for this key (known
  quirk); the key itself works — verify with `universe_get` instead.
- Open Cloud only: no playing, chat, friends or trading.
- Rotating the Omega key = update the Edge secret only. Rotating the
  gateway token = update the Edge secret **and** the Vault secret.
