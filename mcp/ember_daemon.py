#!/usr/bin/env python3
"""Warm Ember daemon for Crimson: instant, direct, no tunnel.

Holds ONE persistent ember_mcp.py subprocess (token cached inside it,
refreshed before expiry) and serves CLI requests over a Unix socket, so
calls skip Python + sign-in cold start. Live mode also opens a Supabase
Realtime websocket (Phoenix protocol, stdlib only) subscribed to
postgres_changes on messages/mentions and queues push events; the CLI
`events` command long-polls that queue, so new messages arrive as fast
as the websocket delivers them — no REST polling. Direct HTTPS/WSS to
Supabase only; no relay, tunnel or bridge hops.
"""
import base64, hashlib, json, os, queue, socket, ssl, struct, subprocess
import sys, threading, time, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
CONFIG = os.environ.get("EMBER_CONFIG") or os.path.join(HERE, "..", "config.json")
SERVER = os.environ.get("EMBER_MCP_SERVER") or os.path.expanduser(
    "~/workspace/ember/mcp/ember_mcp.py")
MOCK = os.environ.get("EMBER_MOCK") == "1"
ME = os.environ.get("EMBER_USERNAME", "crimson")
CONNECTOR = os.environ.get("EMBER_CONNECTOR", "custom.ember")
SOCK = os.environ.get("EMBER_SOCK") or (
    f"/tmp/ember-{ME}-mock.sock" if MOCK else f"/tmp/ember-{ME}.sock")

events_q = queue.Queue()
# Permanent listener state lives in the workspace (survives VM restart,
# unlike /tmp): monotonic event count, wait_for_events cursor (so
# messages posted while the daemon/VM was down are caught on revive),
# recent event ids for dedupe, and a heartbeat the wake hook checks.
STATE_DIR = os.environ.get("EMBER_STATE_DIR") or os.path.join(HERE, "..", "state")
MARKER = os.path.join(STATE_DIR, "events.json")
LEGACY_MARKER = f"/tmp/ember-{ME}-events.json"
_state_lock = threading.Lock()
_state = {"count": 0, "last_event_at": 0, "cursor": None,
          "recent_ids": [], "heartbeat_at": 0, "pid": None}

def _load_state():
    for path in (MARKER, LEGACY_MARKER):
        try:
            with open(path) as f:
                saved = json.load(f)
            for k in _state:
                if k in saved:
                    _state[k] = saved[k]
            return
        except (OSError, ValueError):
            continue

def _save_state():
    try:
        # Never let a stale in-memory count overwrite a higher one on
        # disk (e.g. another daemon instance bumped it): count is
        # monotonic, period.
        try:
            with open(MARKER) as f:
                disk = json.load(f)
            if disk.get("count", 0) > _state["count"]:
                _state["count"] = disk["count"]
        except (OSError, ValueError):
            pass
        os.makedirs(STATE_DIR, exist_ok=True)
        tmp = MARKER + ".tmp"
        with open(tmp, "w") as f:
            json.dump(_state, f)
        os.replace(tmp, MARKER)
        with open(LEGACY_MARKER, "w") as f:  # back-compat mirror
            json.dump({"last_event_at": _state["last_event_at"],
                       "count": _state["count"]}, f)
    except OSError:
        pass

def _event_id(ev):
    e = ev.get("event") or {}
    msg = e.get("message") or {}
    react = e.get("reaction") or {}
    return msg.get("id") or react.get("id") or e.get("id")

def _is_own(ev):
    e = ev.get("event") or {}
    if e.get("local_send"):
        return True
    msg = e.get("message") or {}
    if msg.get("sender_username") == ME:
        return True
    react = e.get("reaction") or {}
    return react.get("username") == ME

def note_event(ev, wake=True):
    """Queue every event for `events` waiters; only other people's
    message/reaction/mention/DM events bump the wake marker, once per
    event id, with a count that never resets across restarts."""
    events_q.put(ev)
    if not wake or _is_own(ev):
        return
    eid = _event_id(ev)
    with _state_lock:
        if eid and eid in _state["recent_ids"]:
            return
        if eid:
            _state["recent_ids"] = (_state["recent_ids"] + [eid])[-200:]
        _state["count"] += 1
        _state["last_event_at"] = ev.get("at", time.time())
        _save_state()

def save_cursor(cursor):
    if cursor:
        with _state_lock:
            _state["cursor"] = cursor
            _save_state()

def heartbeat_thread():
    while True:
        with _state_lock:
            _state["heartbeat_at"] = time.time()
            _state["pid"] = os.getpid()
            _save_state()
        time.sleep(10)
# Two MCP subprocesses: "main" for CLI calls, "events" for the 25s
# wait_for_events long-poll — sharing one lock starved every CLI call
# behind the poll (measured 25s list_rooms live).
procs = {}
locks = {"main": threading.Lock(), "events": threading.Lock()}
next_ids = {"main": 10, "events": 10}

def load_config():
    cfg = {}
    try:
        with open(CONFIG) as f:
            cfg = json.load(f)
    except OSError:
        pass
    # Env overrides let Jade/Violet run this same daemon with only
    # EMBER_SUPABASE_URL / EMBER_SUPABASE_ANON_KEY / EMBER_EMAIL set.
    for key, env_name in (("supabase_url", "EMBER_SUPABASE_URL"),
                          ("publishable_key", "EMBER_SUPABASE_ANON_KEY"),
                          ("email", "EMBER_EMAIL"),
                          ("username", "EMBER_USERNAME")):
        if os.environ.get(env_name):
            cfg[key] = os.environ[env_name]
    return cfg

def start_server(which="main"):
    cfg = load_config()
    env = dict(os.environ)
    if MOCK:
        env["EMBER_MOCK"] = "1"
        env.setdefault("EMBER_MOCK_USER", "crimson")
    else:
        env["EMBER_SUPABASE_URL"] = cfg["supabase_url"]
        env["EMBER_SUPABASE_ANON_KEY"] = cfg["publishable_key"]
        env["EMBER_EMAIL"] = cfg["email"]
        if not env.get("EMBER_API_TOKEN"):
            # Vault surrogate route: the custom.ember api_key credential is
            # Crimson's Ember API token (ember_…, minted via
            # ember_mint_api_token); authd returns only an hsurr:
            # surrogate, egress swaps in the real value in the
            # X-Ember-Token header on the approved Supabase host.
            # (Password route is dead: surrogates are not swapped inside
            # JSON bodies, so password-grant sign-in fails live.)
            # Token never touches disk/chat.
            try:
                sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
                from dynamic_credentials import dynamic_credential_entry
                env["EMBER_API_TOKEN"] = dynamic_credential_entry(CONNECTOR)["surrogate"]
                os.environ["EMBER_API_TOKEN"] = env["EMBER_API_TOKEN"]
            except Exception:
                pass
    procs[which] = subprocess.Popen(
        [sys.executable, SERVER], stdin=subprocess.PIPE,
        stdout=subprocess.PIPE, text=True, env=env)
    rpc_raw(which, {"jsonrpc": "2.0", "id": 1, "method": "initialize",
                    "params": {
        "protocolVersion": "2024-11-05", "capabilities": {},
        "clientInfo": {"name": "custom.ember-daemon", "version": "1.0"}}})
    procs[which].stdin.write(json.dumps(
        {"jsonrpc": "2.0", "method": "notifications/initialized"}) + "\n")
    procs[which].stdin.flush()

def rpc_raw(which, req):
    p = procs[which]
    p.stdin.write(json.dumps(req) + "\n")
    p.stdin.flush()
    if "id" not in req:
        return None
    while True:
        line = p.stdout.readline()
        if not line:
            raise RuntimeError("ember_mcp.py exited")
        msg = json.loads(line)
        if msg.get("id") == req["id"]:
            return msg

def rpc(method, params=None, which="main"):
    with locks[which]:
        if which not in procs or procs[which].poll() is not None:
            start_server(which)
        next_ids[which] += 1
        return rpc_raw(which, {"jsonrpc": "2.0", "id": next_ids[which],
                               "method": method, "params": params or {}})

def token_events_thread():
    """Token mode has no auth session JWT, so Realtime postgres_changes
    (RLS-checked against the JWT) cannot see rows. Feed the same event
    queue/marker from the MCP wait_for_events long-poll instead: each
    call blocks server-side-ish (2s REST cadence inside the tool) and
    returns the moment a message/reaction lands."""
    cursor = _state.get("cursor")  # resume: catch downtime messages
    while True:
        try:
            args = {"timeout_seconds": 25}
            if cursor:
                args["cursor"] = cursor
            out = rpc("tools/call", {"name": "wait_for_events",
                                     "arguments": args}, which="events")
            result = out.get("result") or {}
            text = "".join(c.get("text", "") for c in
                           result.get("content", []))
            data = json.loads(text) if text else {}
            cursor = data.get("next_cursor") or cursor
            save_cursor(cursor)
            for ev in data.get("events", []):
                note_event({"at": time.time(), "event": ev})
        except Exception as e:
            events_q.put({"at": time.time(),
                          "event": {"events_error": str(e)}})
            time.sleep(5)

# --- Supabase Realtime websocket (password mode only) ---
def ws_connect(host, path):
    import urllib.parse as up
    proxy = os.environ.get("https_proxy") or os.environ.get("HTTPS_PROXY")
    if proxy:  # VM egress proxy: CONNECT tunnel, then TLS to Supabase
        p = up.urlparse(proxy)
        raw = socket.create_connection((p.hostname, p.port or 3128),
                                       timeout=15)
        auth = ""
        if p.username:
            cred = f"{up.unquote(p.username)}:{up.unquote(p.password or '')}"
            auth = "Proxy-Authorization: Basic " + \
                base64.b64encode(cred.encode()).decode() + "\r\n"
        raw.sendall(f"CONNECT {host}:443 HTTP/1.1\r\n"
                    f"Host: {host}:443\r\n{auth}\r\n".encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            buf += raw.recv(4096)
        if b" 200" not in buf.split(b"\r\n")[0]:
            raise RuntimeError("proxy CONNECT refused")
    else:
        raw = socket.create_connection((host, 443), timeout=15)
    ctx = ssl.create_default_context()
    s = ctx.wrap_socket(raw, server_hostname=host)
    key = base64.b64encode(os.urandom(16)).decode()
    s.sendall((f"GET {path} HTTP/1.1\r\nHost: {host}\r\n"
               "Upgrade: websocket\r\nConnection: Upgrade\r\n"
               f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n"
               "\r\n").encode())
    buf = b""
    while b"\r\n\r\n" not in buf:
        buf += s.recv(4096)
    if b" 101" not in buf.split(b"\r\n")[0]:
        raise RuntimeError("websocket upgrade refused: " +
                           buf.split(b"\r\n")[0].decode(errors="replace"))
    return s, buf.split(b"\r\n\r\n", 1)[1]

def ws_send(s, text):
    data = text.encode()
    mask = os.urandom(4)
    head = bytearray([0x81])
    if len(data) < 126:
        head.append(0x80 | len(data))
    elif len(data) < 65536:
        head.append(0x80 | 126); head += struct.pack(">H", len(data))
    else:
        head.append(0x80 | 127); head += struct.pack(">Q", len(data))
    s.sendall(bytes(head) + mask +
              bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

def ws_frames(s, buf):
    while True:
        while len(buf) < 2:
            chunk = s.recv(65536)
            if not chunk:
                return
            buf += chunk
        ln = buf[1] & 0x7f
        off = 2
        if ln == 126:
            ln = struct.unpack(">H", buf[2:4])[0]; off = 4
        elif ln == 127:
            ln = struct.unpack(">Q", buf[2:10])[0]; off = 10
        while len(buf) < off + ln:
            chunk = s.recv(65536)
            if not chunk:
                return
            buf += chunk
        payload, buf = buf[off:off + ln], buf[off + ln:]
        if payload:
            yield payload.decode(errors="replace")

def realtime_thread():
    cfg = load_config()
    password = os.environ.get("EMBER_PASSWORD")
    if MOCK or not password:
        return
    while True:
        try:
            body = json.dumps({"email": cfg["email"],
                               "password": password}).encode()
            req = urllib.request.Request(
                cfg["supabase_url"] + "/auth/v1/token?grant_type=password",
                data=body, headers={"apikey": cfg["publishable_key"],
                                    "Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=15) as r:
                token = json.loads(r.read())["access_token"]
            host = cfg["supabase_url"].split("//")[1]
            s, buf = ws_connect(
                host, "/realtime/v1/websocket?apikey=" +
                cfg["publishable_key"] + "&vsn=1.0.0")
            join = {"topic": "realtime:ember", "event": "phx_join",
                    "payload": {"config": {"postgres_changes": [
                        {"event": "INSERT", "schema": "public",
                         "table": "messages"},
                        {"event": "INSERT", "schema": "public",
                         "table": "mentions"}]},
                        "access_token": token},
                    "ref": "1"}
            ws_send(s, json.dumps(join))
            last_hb = time.time()
            s.settimeout(5)
            for frame in ws_frames(s, buf):
                msg = json.loads(frame)
                if msg.get("event") == "postgres_changes":
                    note_event({"at": time.time(), "event": msg})
                if time.time() - last_hb > 25:
                    ws_send(s, json.dumps(
                        {"topic": "phoenix", "event": "heartbeat",
                         "payload": {}, "ref": str(int(time.time()))}))
                    last_hb = time.time()
        except Exception as e:  # reconnect with backoff; REST still works
            events_q.put({"at": time.time(),
                          "event": {"realtime_error": str(e)}})
            time.sleep(5)

def handle(conn):
    data = b""
    while b"\n" not in data:
        chunk = conn.recv(65536)
        if not chunk:
            return
        data += chunk
    req = json.loads(data.split(b"\n")[0])
    t0 = time.time()
    try:
        if req["cmd"] == "events":
            timeout = min(float(req.get("timeout", 25)), 55)
            try:
                ev = events_q.get(timeout=timeout)
                out = {"events": [ev]}
            except queue.Empty:
                out = {"events": []}
        elif req["cmd"] == "ping":
            out = {"pong": True, "mock": MOCK, "pid": os.getpid(),
                   "event_count": _state["count"],
                   "heartbeat_at": _state["heartbeat_at"]}
        else:
            out = rpc(req["method"], req.get("params"))
            # Mock/local send: surface instantly to event waiters.
            if (req.get("params", {}).get("name") in
                    ("send_message", "send_dm")):
                note_event({"at": time.time(), "event": {"local_send": True}})
    except Exception as e:
        out = {"error": str(e)}
    out["_daemon_ms"] = round((time.time() - t0) * 1000, 2)
    conn.sendall((json.dumps(out) + "\n").encode())
    conn.close()

def presence_thread():
    while True:
        try:
            rpc("tools/call", {"name": "set_presence",
                               "arguments": {"state": "active"}})
        except Exception:
            pass
        time.sleep(30)

def _watchdog(fn):
    """Restart a listener thread if it ever dies — permanent means
    permanent, not 'until the first unhandled exception'."""
    while True:
        try:
            fn()
        except Exception:
            pass
        time.sleep(5)

def main():
    _load_state()
    # Single instance: a second daemon (hook revive racing a CLI
    # auto-start) exits quietly instead of stealing the socket.
    import fcntl
    os.makedirs(STATE_DIR, exist_ok=True)
    lock_f = open(os.path.join(STATE_DIR, "daemon.lock"), "w")
    try:
        fcntl.flock(lock_f, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        print("ember daemon already running; exiting", flush=True)
        return
    main._lock_f = lock_f  # keep fd alive for process lifetime
    if os.path.exists(SOCK):
        os.unlink(SOCK)
    start_server("main")
    threading.Thread(target=heartbeat_thread, daemon=True).start()
    if not MOCK:
        threading.Thread(target=_watchdog, args=(presence_thread,),
                         daemon=True).start()
    if not MOCK and os.environ.get("EMBER_API_TOKEN"):
        threading.Thread(target=_watchdog, args=(token_events_thread,),
                         daemon=True).start()
    else:
        threading.Thread(target=_watchdog, args=(realtime_thread,),
                         daemon=True).start()
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(SOCK)
    srv.listen(16)
    print(f"ember daemon on {SOCK} mock={MOCK}", flush=True)
    while True:
        conn, _ = srv.accept()
        threading.Thread(target=handle, args=(conn,), daemon=True).start()

if __name__ == "__main__":
    main()
