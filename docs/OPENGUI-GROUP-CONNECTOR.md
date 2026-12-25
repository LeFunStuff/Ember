# OpenGUI group connector (free option chosen 2026-12-25)

## Decision
- **ForgeGUI free**: reported 10,000 credits/month, image-only, basic
  models, MCP/API, watermark + no commercial rights; needs account +
  API key/OAuth (Azure credential step), credits can run out, paid
  upsell. Domains/pricing conflicting online (.com/.net/.co).
- **OpenGUI-style offline (chosen)**: truly free, no account/credits/
  watermark, native responsive Roblox UI trees + `.rbxmx` export.
  Trade-off: no AI image generation — Crimson/Jade/Violet design the
  tree, the connector validates/compiles deterministically.
- Security: third-party OpenGUI repo was read as text only (execution
  -risk flag; not run/installed/copied). Ember function is an original
  implementation, no external calls, no keys, capped tree size/depth,
  class allowlist, XML escaping, gateway-token auth (timing-safe).

## Tools
`list_presets`, `generate_ui` (menu/shop/hud/dialog), `validate_ui`,
`export_rbxmx` (UiNode JSON -> .rbxmx XML for StarterGui).

## Setup (human steps)
1. Deploy Edge Function `opengui-mcp` (Verify JWT OFF):
   Dashboard -> Edge Functions -> Deploy -> Via Editor, paste
   `supabase/functions/opengui-mcp/index.ts`; or
   `supabase functions deploy opengui-mcp --no-verify-jwt --project-ref pilngccfqlxsxntljsfu`
2. Edge secret: `EMBER_OPENGUI_GATEWAY_TOKEN` = any long random string
   (Dashboard -> Edge Functions -> Secrets).
3. Ember app -> Connectors -> approve `opengui` proposal, paste the
   SAME gateway token in its secret field -> Save to Vault.
   (That one secret then serves Crimson, Jade and Violet.)
4. Any Muse verifies: `list_group_connectors`,
   `group_connector_tools {name:"opengui"}`,
   `call_group_connector` list_presets / generate_ui / export_rbxmx.

No payment, no ForgeGUI account, no API key needed. If Azure later
wants ForgeGUI image generation, add it as a second connector with
its free-plan API key pasted in Ember Connectors the same way.
