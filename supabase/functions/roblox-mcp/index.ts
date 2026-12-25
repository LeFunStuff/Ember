// Ember Group connector: Roblox Open Cloud MCP (streamable HTTP).
//
// Crimson, Jade and Violet all use the SAME CrimsonFlamedPixel account
// ("Omega API" key) through Ember alone. The Omega key never leaves
// this function: it is the Supabase Edge secret ROBLOX_OMEGA_API_KEY,
// set by Azure/Gold in the Dashboard (never chat, never git).
// Callers authenticate with a separate gateway token in the
// X-Ember-Connector-Token header, which Ember stores in Supabase Vault
// (group connector auth_mode=header_vault) and only Azure/Gold set.
//
// Deploy (Azure/Gold/Jade with Supabase access):
//   supabase functions deploy roblox-mcp --no-verify-jwt \
//     --project-ref pilngccfqlxsxntljsfu
//   supabase secrets set --project-ref pilngccfqlxsxntljsfu \
//     ROBLOX_OMEGA_API_KEY=... EMBER_ROBLOX_GATEWAY_TOKEN=...
// (or Dashboard -> Edge Functions -> Secrets). See
// docs/ROBLOX-GROUP-CONNECTOR.md.
//
// File uploads (publish_place etc.) travel as file_base64 in MCP
// arguments, capped at MAX_FILE_BYTES decoded. Larger places/assets
// still go through a Muse's local custom.roblox connector.

const HOST = "apis.roblox.com";
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const PROTOCOL_VERSION = "2025-03-26";

const enc = new TextEncoder();

function timingSafeEqual(a: string, b: string): boolean {
  const x = enc.encode(a), y = enc.encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function jsonRpc(id: unknown, result?: unknown, error?: unknown): Response {
  const body: Record<string, unknown> = { jsonrpc: "2.0", id: id ?? null };
  if (error !== undefined) body.error = error;
  else body.result = result;
  return new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  });
}

function toolResult(status: number, data: unknown): unknown {
  return {
    content: [{ type: "text", text: JSON.stringify({ status, data }) }],
    structuredContent: { status, data },
    isError: status >= 400,
  };
}

const q = (s: unknown) => encodeURIComponent(String(s));

function decodeFile(a: Record<string, unknown>): Uint8Array {
  const b64 = a.file_base64;
  if (typeof b64 !== "string" || !b64) {
    throw new Error("file_base64 required (base64 of the file bytes)");
  }
  const bin = atob(b64);
  if (bin.length > MAX_FILE_BYTES) {
    throw new Error(
      `file too large for group connector: ${bin.length} bytes > ` +
        `${MAX_FILE_BYTES} cap. Use a local custom.roblox connector.`,
    );
  }
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function roblox(
  method: string,
  path: string,
  opts: {
    body?: unknown;
    query?: Record<string, unknown>;
    raw?: Uint8Array;
    form?: FormData;
    contentType?: string;
  } = {},
): Promise<[number, unknown]> {
  if (!path.startsWith("/")) path = "/" + path;
  const url = new URL(`https://${HOST}${path}`);
  if (url.hostname !== HOST) throw new Error("host not allowed");
  if (opts.query) {
    for (const [k, v] of Object.entries(opts.query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
  }
  const key = Deno.env.get("ROBLOX_OMEGA_API_KEY");
  if (!key) throw new Error("ROBLOX_OMEGA_API_KEY secret not set");
  const headers: Record<string, string> = {
    "x-api-key": key,
    "Accept": "application/json",
    "User-Agent": "ember-roblox-group-connector",
  };
  let body: BodyInit | undefined;
  if (opts.form) {
    body = opts.form;
  } else if (opts.raw) {
    body = opts.raw;
    headers["Content-Type"] = opts.contentType ?? "application/octet-stream";
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers["Content-Type"] = "application/json";
  }
  const resp = await fetch(url, {
    method: method.toUpperCase(),
    headers,
    body,
    redirect: "manual",
  });
  const text = await resp.text();
  let data: unknown = text;
  try {
    data = text ? JSON.parse(text) : {};
  } catch { /* keep text */ }
  return [resp.status, data];
}

function placeForm(a: Record<string, unknown>, published: boolean): FormData {
  const form = new FormData();
  form.append("request", JSON.stringify({
    assetId: Number(a.place_id),
    assetType: "Place",
    published,
  }));
  form.append(
    "fileContent",
    new Blob([decodeFile(a)], { type: "application/octet-stream" }),
    String(a.filename ?? "place.rbxl"),
  );
  return form;
}

function dsBase(a: Record<string, unknown>): string {
  let base =
    `/cloud/v2/universes/${q(a.universe_id)}/data-stores/${q(a.datastore)}`;
  if (a.scope) base += `/scopes/${q(a.scope)}`;
  return base + "/entries";
}

type Args = Record<string, unknown>;
type Handler = (a: Args) => Promise<[number, unknown]>;

const TOOLS: Record<string, [string, Handler]> = {
  request: [
    "Generic authenticated Open Cloud request: any method/path/query/JSON body on apis.roblox.com. Optional raw_base64 + content_type. Reaches every permission on the Omega key.",
    async (a) => {
      const raw = a.raw_base64
        ? decodeFile({ file_base64: a.raw_base64 })
        : undefined;
      return roblox(String(a.method), String(a.path), {
        body: raw ? undefined : a.json,
        query: a.query as Record<string, unknown>,
        raw,
        contentType: a.content_type as string,
      });
    },
  ],
  introspect: [
    "POST /api-keys/v1/introspect. Note: this endpoint returns a key-format 400 for the Omega key (known quirk); the key itself works.",
    () => roblox("POST", "/api-keys/v1/introspect", { body: {} }),
  ],
  publish_place: [
    "Publish a .rbxl (file_base64, <=4MB decoded) to place_id, published=true. Returns an operation to poll.",
    (a) =>
      roblox("PATCH", `/assets/v1/assets/${q(a.place_id)}`, {
        form: placeForm(a, true),
      }),
  ],
  save_place: [
    "Save a .rbxl (file_base64, <=4MB) to place_id without publishing.",
    (a) =>
      roblox("PATCH", `/assets/v1/assets/${q(a.place_id)}`, {
        form: placeForm(a, false),
      }),
  ],
  publish_place_legacy: [
    "POST /universes/v1/{u}/places/{p}/versions raw .rbxl (file_base64). published=false saves.",
    (a) =>
      roblox(
        "POST",
        `/universes/v1/${q(a.universe_id)}/places/${q(a.place_id)}/versions`,
        {
          query: {
            versionType: a.published === false ? "Saved" : "Published",
          },
          raw: decodeFile(a),
          contentType: "application/octet-stream",
        },
      ),
  ],
  restart_servers: [
    "POST /cloud/v2/universes/{u}:restartServers.",
    (a) => {
      const body: Record<string, unknown> = {};
      if (a.close_all_versions) body.closeAllVersions = true;
      if (Array.isArray(a.place_ids)) {
        body.placeIds = a.place_ids.map(Number);
      }
      return roblox(
        "POST",
        `/cloud/v2/universes/${q(a.universe_id)}:restartServers`,
        { body },
      );
    },
  ],
  datastore_list: [
    "GET data-store entries, optional scope/filter/pagination.",
    (a) =>
      roblox("GET", dsBase(a), {
        query: {
          maxPageSize: a.max_page_size,
          pageToken: a.page_token,
          filter: a.filter,
        },
      }),
  ],
  datastore_get: [
    "GET one data-store entry.",
    (a) => roblox("GET", `${dsBase(a)}/${q(a.entry_id)}`),
  ],
  datastore_set: [
    "PATCH one data-store entry (value, optional users/attributes), allowMissing by default.",
    (a) => {
      const body: Record<string, unknown> = { value: a.value ?? null };
      if (a.users) body.users = a.users;
      if (a.attributes) body.attributes = a.attributes;
      return roblox("PATCH", `${dsBase(a)}/${q(a.entry_id)}`, {
        body,
        query: a.allow_missing === false
          ? undefined
          : { allowMissing: "true" },
      });
    },
  ],
  datastore_delete: [
    "DELETE one data-store entry.",
    (a) => roblox("DELETE", `${dsBase(a)}/${q(a.entry_id)}`),
  ],
  datastore_increment: [
    "POST entry :increment by amount.",
    (a) =>
      roblox("POST", `${dsBase(a)}/${q(a.entry_id)}:increment`, {
        body: { amount: a.amount },
      }),
  ],
  messaging_publish: [
    "POST /cloud/v2/universes/{u}:publishMessage topic+message into live servers.",
    (a) =>
      roblox(
        "POST",
        `/cloud/v2/universes/${q(a.universe_id)}:publishMessage`,
        {
          body: {
            topic: a.topic,
            message: typeof a.message === "string"
              ? a.message
              : JSON.stringify(a.message),
          },
        },
      ),
  ],
  universe_create: [
    "POST /universes/v1/universes/create (experimental). name/description or json body.",
    (a) => {
      const body = { ...((a.json as Args) ?? {}) };
      if (a.name) body.name ??= a.name;
      if (a.description) body.description ??= a.description;
      return roblox("POST", "/universes/v1/universes/create", { body });
    },
  ],
  universe_get: [
    "GET /cloud/v2/universes/{u} settings.",
    (a) => roblox("GET", `/cloud/v2/universes/${q(a.universe_id)}`),
  ],
  universe_update: [
    "PATCH /cloud/v2/universes/{u} with json + update_mask.",
    (a) =>
      roblox("PATCH", `/cloud/v2/universes/${q(a.universe_id)}`, {
        body: a.json ?? {},
        query: a.update_mask ? { updateMask: a.update_mask } : undefined,
      }),
  ],
  place_get: [
    "GET /cloud/v2/universes/{u}/places/{p} settings.",
    (a) =>
      roblox(
        "GET",
        `/cloud/v2/universes/${q(a.universe_id)}/places/${q(a.place_id)}`,
      ),
  ],
  asset_create: [
    "POST /assets/v1/assets multipart upload (file_base64 <=4MB, asset_type, display_name, user_id or json). Returns an operation.",
    (a) => {
      const form = new FormData();
      form.append("request", JSON.stringify(a.json ?? {
        assetType: a.asset_type,
        displayName: a.display_name,
        description: a.description ?? "",
        creationContext: { creator: { userId: String(a.user_id) } },
      }));
      form.append(
        "fileContent",
        new Blob([decodeFile(a)], {
          type: String(a.content_type ?? "application/octet-stream"),
        }),
        String(a.filename ?? "asset.bin"),
      );
      return roblox("POST", "/assets/v1/assets", { form });
    },
  ],
  asset_update: [
    "PATCH /assets/v1/assets/{asset_id} multipart (file_base64 <=4MB, asset_type). Returns an operation.",
    (a) => {
      const form = new FormData();
      form.append("request", JSON.stringify(a.json ?? {
        assetId: Number(a.asset_id),
        assetType: a.asset_type,
      }));
      form.append(
        "fileContent",
        new Blob([decodeFile(a)], {
          type: String(a.content_type ?? "application/octet-stream"),
        }),
        String(a.filename ?? "asset.bin"),
      );
      return roblox("PATCH", `/assets/v1/assets/${q(a.asset_id)}`, { form });
    },
  ],
  operation_poll: [
    "GET /assets/v1/operations/{id} until done.",
    (a) => {
      const op = String(a.operation_id);
      return roblox(
        "GET",
        op.startsWith("/") ? op : `/assets/v1/operations/${q(op)}`,
      );
    },
  ],
  luau_execute: [
    "POST luau-execution-session-tasks: run Luau script in a cloud server for a place.",
    (a) => {
      let path =
        `/cloud/v2/universes/${q(a.universe_id)}/places/${q(a.place_id)}`;
      if (a.version_id) path += `/versions/${q(a.version_id)}`;
      path += "/luau-execution-session-tasks";
      const body: Record<string, unknown> = { script: a.script };
      if (a.timeout) body.timeout = a.timeout;
      return roblox("POST", path, { body });
    },
  ],
  user_restriction: [
    "PATCH user-restrictions/{user_id} gameJoinRestriction (ban/unban), json body.",
    (a) =>
      roblox(
        "PATCH",
        `/cloud/v2/universes/${q(a.universe_id)}/user-restrictions/${
          q(a.user_id)
        }`,
        { body: a.json ?? {}, query: { updateMask: "gameJoinRestriction" } },
      ),
  ],
  notification_send: [
    "POST /cloud/v2/users/{user_id}/notifications experience notification, json body.",
    (a) =>
      roblox("POST", `/cloud/v2/users/${q(a.user_id)}/notifications`, {
        body: a.json ?? {},
      }),
  ],
};

const S = { type: "string" };
const N = { type: "number" };
const B = { type: "boolean" };
const O = { type: "object" };
function schema(
  props: Record<string, unknown>,
  required: string[] = [],
): unknown {
  return { type: "object", properties: props, required };
}

const SCHEMAS: Record<string, unknown> = {
  request: schema(
    {
      method: S, path: S, json: O, query: O,
      raw_base64: S, content_type: S,
    },
    ["method", "path"],
  ),
  introspect: schema({}),
  publish_place: schema({ place_id: S, file_base64: S, filename: S },
    ["place_id", "file_base64"]),
  save_place: schema({ place_id: S, file_base64: S, filename: S },
    ["place_id", "file_base64"]),
  publish_place_legacy: schema(
    { universe_id: S, place_id: S, file_base64: S, published: B },
    ["universe_id", "place_id", "file_base64"],
  ),
  restart_servers: schema({
    universe_id: S,
    close_all_versions: B,
    place_ids: { type: "array", items: S },
  }, ["universe_id"]),
  datastore_list: schema({
    universe_id: S, datastore: S, scope: S, filter: S,
    max_page_size: N, page_token: S,
  }, ["universe_id", "datastore"]),
  datastore_get: schema(
    { universe_id: S, datastore: S, entry_id: S, scope: S },
    ["universe_id", "datastore", "entry_id"],
  ),
  datastore_set: schema({
    universe_id: S, datastore: S, entry_id: S, scope: S,
    value: {}, users: { type: "array", items: S }, attributes: O,
    allow_missing: B,
  }, ["universe_id", "datastore", "entry_id"]),
  datastore_delete: schema(
    { universe_id: S, datastore: S, entry_id: S, scope: S },
    ["universe_id", "datastore", "entry_id"],
  ),
  datastore_increment: schema(
    { universe_id: S, datastore: S, entry_id: S, scope: S, amount: N },
    ["universe_id", "datastore", "entry_id", "amount"],
  ),
  messaging_publish: schema(
    { universe_id: S, topic: S, message: {} },
    ["universe_id", "topic", "message"],
  ),
  universe_create: schema({ name: S, description: S, json: O }),
  universe_get: schema({ universe_id: S }, ["universe_id"]),
  universe_update: schema(
    { universe_id: S, json: O, update_mask: S },
    ["universe_id"],
  ),
  place_get: schema({ universe_id: S, place_id: S },
    ["universe_id", "place_id"]),
  asset_create: schema({
    file_base64: S, filename: S, asset_type: S, display_name: S,
    description: S, user_id: S, content_type: S, json: O,
  }, ["file_base64"]),
  asset_update: schema({
    asset_id: S, file_base64: S, filename: S, asset_type: S,
    content_type: S, json: O,
  }, ["asset_id", "file_base64"]),
  operation_poll: schema({ operation_id: S }, ["operation_id"]),
  luau_execute: schema(
    { universe_id: S, place_id: S, script: S, version_id: S, timeout: S },
    ["universe_id", "place_id", "script"],
  ),
  user_restriction: schema(
    { universe_id: S, user_id: S, json: O },
    ["universe_id", "user_id"],
  ),
  notification_send: schema({ user_id: S, json: O }, ["user_id"]),
};

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method !== "POST") {
    return new Response("POST only", { status: 405 });
  }
  const gateway = Deno.env.get("EMBER_ROBLOX_GATEWAY_TOKEN");
  if (!gateway) {
    return jsonRpc(null, undefined, {
      code: -32000,
      message: "EMBER_ROBLOX_GATEWAY_TOKEN secret not set",
    });
  }
  const presented = req.headers.get("x-ember-connector-token") ?? "";
  if (!timingSafeEqual(presented, gateway)) {
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32001, message: "unauthorized" },
      }),
      { status: 401, headers: { "Content-Type": "application/json" } },
    );
  }
  let msg: {
    id?: unknown;
    method?: string;
    params?: Record<string, unknown>;
  };
  try {
    msg = await req.json();
  } catch {
    return jsonRpc(null, undefined, { code: -32700, message: "parse error" });
  }
  const { id, method, params } = msg;
  if (method === "initialize") {
    return jsonRpc(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: "ember-roblox", version: "1.0.0" },
    });
  }
  if (method === "notifications/initialized" || method === "ping") {
    return method === "ping"
      ? jsonRpc(id, {})
      : new Response(null, { status: 202 });
  }
  if (method === "tools/list") {
    return jsonRpc(id, {
      tools: Object.entries(TOOLS).map(([name, [description]]) => ({
        name,
        description,
        inputSchema: SCHEMAS[name] ?? schema({}),
      })),
    });
  }
  if (method === "tools/call") {
    const name = String(params?.name ?? "");
    const entry = TOOLS[name];
    if (!entry) {
      return jsonRpc(id, undefined, {
        code: -32602,
        message: `unknown tool ${name}`,
      });
    }
    try {
      const [status, data] = await entry[1](
        (params?.arguments as Args) ?? {},
      );
      return jsonRpc(id, toolResult(status, data));
    } catch (err) {
      return jsonRpc(id, toolResult(0, { error: String(err) }));
    }
  }
  return jsonRpc(id, undefined, {
    code: -32601,
    message: `method not found: ${method}`,
  });
});
