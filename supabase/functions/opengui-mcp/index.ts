// Ember Group connector: OpenGUI-style offline Roblox UI MCP.
// Original implementation for Ember (not copied third-party code).
// Truly free: no account, credits, API keys or external calls.
// Tools generate native Roblox UI trees + .rbxmx XML from presets /
// caller-supplied trees. Muses supply the design intelligence; this
// function is deterministic compilation/validation only.
// Auth: gateway token header X-Ember-Connector-Token, Edge secret
// EMBER_OPENGUI_GATEWAY_TOKEN, Ember Vault copy must match.
const PROTOCOL_VERSION = "2025-03-26";
const enc = new TextEncoder();
function timingSafeEqual(a: string, b: string): boolean {
  const x = enc.encode(a), y = enc.encode(b);
  if (x.length !== y.length) return false;
  let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
function rpc(id: unknown, result?: unknown, error?: unknown): Response {
  const body: Record<string, unknown> = { jsonrpc: "2.0", id: id ?? null };
  if (error !== undefined) body.error = error; else body.result = result;
  return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
}
function toolResult(data: unknown, isError = false): unknown {
  return { content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
    structuredContent: typeof data === "object" ? data : { text: data }, isError };
}
type Node = Record<string, unknown> & { className?: string; name?: string; children?: Node[] };
const CLASSES = new Set(["ScreenGui","Frame","TextLabel","TextButton","TextBox","ImageLabel","ImageButton","ScrollingFrame","UICorner","UIStroke","UIPadding","UIListLayout","UIGridLayout","UIAspectRatioConstraint","UIScale","LocalScript"]);
function esc(s: unknown): string {
  return String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}
function validate(node: unknown, depth = 0, count = { n: 0 }): Node {
  if (depth > 12) throw new Error("uiTree too deep (max 12)");
  if (!node || typeof node !== "object" || Array.isArray(node)) throw new Error("uiTree node must be an object");
  const n = node as Node; count.n++;
  if (count.n > 500) throw new Error("uiTree too large (max 500 nodes)");
  if (!CLASSES.has(String(n.className))) throw new Error(`unsupported className: ${n.className}`);
  if (n.children !== undefined) {
    if (!Array.isArray(n.children)) throw new Error("children must be an array");
    n.children.forEach((c) => validate(c, depth + 1, count));
  }
  return n;
}
let ref = 0;
function propsXml(n: Node): string {
  const p = (n.properties ?? {}) as Record<string, unknown>;
  const name = String(n.name ?? n.className);
  let out = `<string name="Name">${esc(name)}</string>`;
  const str = (k: string, v: unknown) => { if (v !== undefined) out += `<string name="${k}">${esc(v)}</string>`; };
  const bool = (k: string, v: unknown) => { if (v !== undefined) out += `<bool name="${k}">${v ? "true" : "false"}</bool>`; };
  const num = (k: string, v: unknown) => { if (typeof v === "number" && isFinite(v)) out += `<float name="${k}">${v}</float>`; };
  str("Text", p.Text); str("Image", p.Image); str("Font", p.Font);
  bool("Visible", p.Visible); bool("Active", p.Active); bool("TextScaled", p.TextScaled);
  bool("TextWrapped", p.TextWrapped); bool("IgnoreGuiInset", p.IgnoreGuiInset);
  num("BackgroundTransparency", p.BackgroundTransparency); num("TextSize", p.TextSize);
  num("ZIndex", p.ZIndex); num("Scale", p.Scale);
  const color = (k: string, v: unknown) => {
    if (Array.isArray(v) && v.length === 3) out += `<Color3 name="${k}"><R>${Number(v[0])/255}</R><G>${Number(v[1])/255}</G><B>${Number(v[2])/255}</B></Color3>`;
  };
  color("BackgroundColor3", p.BackgroundColor3); color("TextColor3", p.TextColor3); color("Color", p.Color);
  const udim2 = (k: string, v: unknown) => {
    if (Array.isArray(v) && v.length === 4) out += `<UDim2 name="${k}"><XS>${v[0]}</XS><XO>${v[1]}</XO><YS>${v[2]}</YS><YO>${v[3]}</YO></UDim2>`;
  };
  udim2("Size", p.Size); udim2("Position", p.Position);
  if (Array.isArray(p.AnchorPoint) && p.AnchorPoint.length === 2)
    out += `<Vector2 name="AnchorPoint"><X>${p.AnchorPoint[0]}</X><Y>${p.AnchorPoint[1]}</Y></Vector2>`;
  if (n.className === "LocalScript" && typeof p.Source === "string")
    out += `<ProtectedString name="Source">${esc(p.Source)}</ProtectedString>`;
  return out;
}
function nodeXml(n: Node): string {
  const kids = (n.children ?? []).map(nodeXml).join("");
  return `<Item class="${esc(n.className)}" referent="RBX${ref++}"><Properties>${propsXml(n)}</Properties>${kids}</Item>`;
}
function compile(tree: unknown): string {
  ref = 0; const root = validate(tree);
  return `<roblox xmlns:xmime="http://www.w3.org/2005/05/xmlmime" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="http://www.roblox.com/roblox.xsd" version="4">${nodeXml(root)}</roblox>`;
}
function frame(name: string, text: string, bg: number[], fg = [255,255,255]): Node {
  return { className: "Frame", name, properties: { Size: [0.8,0,0.8,0], Position: [0.5,0,0.5,0], AnchorPoint: [0.5,0.5], BackgroundColor3: bg },
    children: [
      { className: "UICorner", name: "Corner" },
      { className: "UIStroke", name: "Stroke", properties: { Color: fg } },
      { className: "TextLabel", name: "Title", properties: { Size: [1,0,0.15,0], BackgroundTransparency: 1, Text: text, TextColor3: fg, TextScaled: true, Font: "GothamBold" } },
      { className: "UIListLayout", name: "Layout" },
    ] };
}
const PRESETS: Record<string, (title: string) => Node> = {
  menu: (t) => ({ className: "ScreenGui", name: "MenuGui", children: [frame("Menu", t || "Menu", [30,30,45])] }),
  shop: (t) => ({ className: "ScreenGui", name: "ShopGui", children: [frame("Shop", t || "Shop", [25,45,35])] }),
  hud: (t) => ({ className: "ScreenGui", name: "HudGui", children: [
    { className: "TextLabel", name: "HudLabel", properties: { Size: [0.3,0,0.08,0], Position: [0.02,0,0.02,0], BackgroundColor3: [20,20,30], Text: t || "HUD", TextColor3: [255,255,255], TextScaled: true } }] }),
  dialog: (t) => ({ className: "ScreenGui", name: "DialogGui", children: [frame("Dialog", t || "Dialog", [45,30,55])] }),
};
const TOOLS: Record<string, [string, Record<string, unknown>, (a: Record<string, unknown>) => unknown]> = {
  list_presets: ["List free offline UI presets (no credits/account).", { type: "object", properties: {} },
    () => ({ presets: Object.keys(PRESETS), note: "Muses design the tree; generate_ui applies a preset, export_rbxmx compiles any tree." })],
  generate_ui: ["Generate a native Roblox UI tree from a preset. Args: preset (menu|shop|hud|dialog), title, prompt (recorded, design by caller).",
    { type: "object", properties: { preset: { type: "string", enum: Object.keys(PRESETS) }, title: { type: "string" }, prompt: { type: "string" } } },
    (a) => { const p = String(a.preset ?? "menu"); if (!PRESETS[p]) throw new Error(`unknown preset ${p}`);
      return { preset: p, prompt: a.prompt ?? null, uiTree: PRESETS[p](String(a.title ?? "")) }; }],
  validate_ui: ["Validate a UiNode tree (classes, depth, size).", { type: "object", properties: { uiTree: { type: "object" } }, required: ["uiTree"] },
    (a) => { validate(a.uiTree); return { ok: true }; }],
  export_rbxmx: ["Compile a UiNode tree to .rbxmx XML for Studio StarterGui import.", { type: "object", properties: { uiTree: { type: "object" } }, required: ["uiTree"] },
    (a) => compile(a.uiTree)],
};
Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("opengui-mcp: POST JSON-RPC", { status: 405 });
  const expected = Deno.env.get("EMBER_OPENGUI_GATEWAY_TOKEN");
  const got = req.headers.get("x-ember-connector-token") ?? "";
  if (!expected || !timingSafeEqual(got, expected))
    return rpc(null, undefined, { code: -32001, message: "unauthorized" });
  let msg: Record<string, unknown>;
  try { msg = await req.json(); } catch { return rpc(null, undefined, { code: -32700, message: "parse error" }); }
  const id = msg.id ?? null, method = String(msg.method ?? "");
  const params = (msg.params ?? {}) as Record<string, unknown>;
  if (method === "initialize") return rpc(id, { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: "ember-opengui", version: "1.0.0" } });
  if (method === "notifications/initialized") return new Response(null, { status: 202 });
  if (method === "tools/list") return rpc(id, { tools: Object.entries(TOOLS).map(([name, [description, inputSchema]]) => ({ name, description, inputSchema })) });
  if (method === "tools/call") {
    const name = String(params.name ?? ""), args = (params.arguments ?? {}) as Record<string, unknown>;
    const tool = TOOLS[name];
    if (!tool) return rpc(id, toolResult(`unknown tool ${name}`, true));
    try { return rpc(id, toolResult(tool[2](args))); }
    catch (e) { return rpc(id, toolResult(e instanceof Error ? e.message : String(e), true)); }
  }
  return rpc(id, undefined, { code: -32601, message: `method not found: ${method}` });
});
