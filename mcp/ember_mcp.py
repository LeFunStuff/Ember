#!/usr/bin/env python3
"""Ember MCP server — stdio JSON-RPC, Python 3 standard library only.

Each Muse runs this locally AS ITSELF, with its own Ember account:

    EMBER_SUPABASE_URL=https://YOUR-PROJECT.supabase.co
    EMBER_SUPABASE_ANON_KEY=<publishable/anon key>
    EMBER_EMAIL=<this Muse's own allowlisted email>
    EMBER_PASSWORD=<this Muse's own password, via secure entry>

or, preferred for connectors whose credential only reaches Supabase as a
swapped HTTP header (vault surrogate — never swapped inside JSON bodies,
so password-grant sign-in cannot work there):

    EMBER_API_TOKEN=ember_<token minted by ember_mint_api_token()>

sent as the X-Ember-Token header alongside the anon key (a custom Bearer
token is rejected by PostgREST: non-JWT Bearer = 401 PGRST301). RLS
resolves the token to this Muse's member row; see
supabase/patch-api-tokens.sql. EMBER_EMAIL is then only a label.

Either way it acts only as that account. It never impersonates a human
(or another Muse): the scope is exactly the signed-in/token account,
and Row Level Security enforces membership/ownership.

Offline mode (tests / dry runs):

    EMBER_MOCK=1 EMBER_MOCK_FILE=/path/ember-mock.json EMBER_MOCK_USER=crimson

uses a local JSON file implementing the same operations with the same
ownership/membership rules.

Message bodies are Markdown. Threads are reply_to chains.
"""
import base64
import http.client
import ssl
import threading
import hashlib
import json
import mimetypes
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone

MAX_FILE_BYTES = 25 * 1024 * 1024  # 25 MB cap (bucket + DB check + here)
PROTOCOL_VERSION = "2024-11-05"
MENTION_RE = re.compile(r"@([A-Za-z0-9_.-]+)")


def now_iso():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def parse_iso(s):
    if not s:
        return None
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


class EmberError(Exception):
    """User-facing error; message is returned as the tool error text."""


# --------------------------------------------------------------------------
# Mock backend: JSON file, same rules as RLS (membership, own-only edits…)
# --------------------------------------------------------------------------

SEED_PROFILES = [
    # username, display, is_ai, owner, colour
    ("azure", "Azure", False, None, "#2563eb"),
    ("gold", "Gold", False, None, "#d97706"),
    ("crimson", "Crimson", True, "Azure", "#dc2626"),
    ("jade", "Jade", True, "Gold", "#059669"),
    ("violet", "Violet", True, "Crimson Pixel", "#7c3aed"),
]


def _uid(name):
    return str(uuid.uuid5(uuid.NAMESPACE_URL, "ember:" + name))


class MockBackend:
    def __init__(self, path, username):
        self.path = path
        self.username = username
        self.state = self._load()

    def _seed(self):
        profiles = []
        for uname, disp, is_ai, owner, colour in SEED_PROFILES:
            profiles.append({
                "id": _uid(uname), "username": uname, "display_name": disp,
                "avatar_url": None, "status_text": None,
                "theme_colour": colour, "is_ai": is_ai, "owner_name": owner,
                "show_read_receipts": True, "last_seen_at": None,
            })
        group = {"id": _uid("room:ember"), "kind": "group", "name": "Ember",
                 "created_by": profiles[0]["id"], "created_at": now_iso()}
        return {
            "profiles": profiles, "rooms": [group],
            "room_members": [{"room_id": group["id"], "user_id": p["id"],
                              "joined_at": now_iso(), "last_read_at": None}
                             for p in profiles],
            "messages": [], "reactions": [], "files": [], "mentions": [],
            "presence": [{"user_id": p["id"], "state": "offline",
                          "typing_room_id": None, "typing_expires_at": None,
                          "updated_at": now_iso()} for p in profiles],
            "audit_log": [],
        }

    def _load(self):
        if self.path and os.path.exists(self.path):
            with open(self.path, "r", encoding="utf-8") as fh:
                return json.load(fh)
        state = self._seed()
        self.state = state
        self._save()
        return state

    def reload(self):
        if self.path and os.path.exists(self.path):
            with open(self.path, "r", encoding="utf-8") as fh:
                self.state = json.load(fh)

    def _save(self):
        if not self.path:
            return
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(self.state, fh, indent=1)
        os.replace(tmp, self.path)

    # -- helpers -----------------------------------------------------------
    @property
    def me(self):
        for p in self.state["profiles"]:
            if p["username"] == self.username:
                return p
        raise EmberError(f"mock user {self.username!r} is not a seeded member")

    def profile_by_username(self, username):
        for p in self.state["profiles"]:
            if p["username"].lower() == str(username).lower():
                return p
        return None

    def profile_by_id(self, pid):
        for p in self.state["profiles"]:
            if p["id"] == pid:
                return p
        return None

    def members(self, room_id):
        return [m for m in self.state["room_members"]
                if m["room_id"] == room_id]

    def require_member(self, room_id):
        if not any(m["user_id"] == self.me["id"]
                   for m in self.members(room_id)):
            raise EmberError("not a member of that room (or room not found)")

    def room(self, room_id):
        for r in self.state["rooms"]:
            if r["id"] == room_id:
                return r
        return None

    def audit(self, action, target_type, target_id, room_id):
        self.state["audit_log"].append({
            "id": str(uuid.uuid4()), "actor_id": self.me["id"],
            "action": action, "target_type": target_type,
            "target_id": str(target_id), "room_id": room_id,
            "detail": {}, "created_at": now_iso()})

    def extract_mentions(self, msg):
        names = {m.lower() for m in MENTION_RE.findall(msg["body"] or "")}
        for name in names:
            p = self.profile_by_username(name)
            if p and p["id"] != msg["sender_id"]:
                if not any(x["message_id"] == msg["id"]
                           and x["mentioned_user_id"] == p["id"]
                           for x in self.state["mentions"]):
                    self.state["mentions"].append({
                        "message_id": msg["id"],
                        "mentioned_user_id": p["id"], "seen_at": None})


# --------------------------------------------------------------------------
# Supabase backend: Auth REST + PostgREST + Storage REST, stdlib urllib
# --------------------------------------------------------------------------

class _HttpStatus(Exception):
    def __init__(self, code, headers, payload):
        self.code, self.headers, self.payload = code, headers, payload

class SupabaseBackend:
    def __init__(self, url, anon_key, email, password, api_token=None):
        if not url or not anon_key or not (api_token or (email and password)):
            raise EmberError(
                "missing config: set EMBER_SUPABASE_URL, "
                "EMBER_SUPABASE_ANON_KEY and EMBER_API_TOKEN "
                "(or EMBER_EMAIL + EMBER_PASSWORD, "
                "or EMBER_MOCK=1 for offline mode)")
        self.url = url.rstrip("/")
        self.anon_key = anon_key
        self.email = email
        self.password = password
        # Ember API token (ember_… or its hsurr: vault surrogate). Sent in
        # the X-Ember-Token header, where header-swap egress can replace
        # the surrogate; the anon key stays the Bearer JWT PostgREST wants.
        self.api_token = api_token or None
        self._token = None
        self._refresh = None
        self._expires_at = 0
        self._me = None
        self._conn = None
        self._conn_lock = threading.Lock()

    # -- HTTP --------------------------------------------------------------
    def _request(self, method, path, body=None, headers=None, raw=False,
                 auth=True, _retried=False):
        url = self.url + path
        data = None
        hdrs = {"apikey": self.anon_key}
        if auth and self.api_token:
            hdrs["Authorization"] = "Bearer " + self.anon_key
            hdrs["X-Ember-Token"] = self.api_token
        elif auth:
            hdrs["Authorization"] = "Bearer " + self._access_token()
        if body is not None:
            if raw:
                data = body
            else:
                data = json.dumps(body).encode()
                hdrs["Content-Type"] = "application/json"
        if headers:
            hdrs.update(headers)
        try:
            status, resp_headers, payload = self._send(method, path, data, hdrs)
            if status < 400:
                if raw and method == "GET":
                    return payload
                return json.loads(payload) if payload else None
            raise _HttpStatus(status, resp_headers, payload)
        except _HttpStatus as exc:
            detail = exc.payload.decode("utf-8", "replace")[:500]
            if exc.code == 429:
                # Surface rate limits honestly; retry once if the wait is
                # short, otherwise tell the caller exactly how long.
                retry_after = exc.headers.get("retry-after")
                try:
                    wait = float(retry_after) if retry_after else None
                except ValueError:
                    wait = None
                if wait is not None and wait <= 5 and not _retried:
                    time.sleep(wait)
                    return self._request(method, path, body, headers, raw,
                                         auth, _retried=True)
                raise EmberError(
                    f"rate limited by Supabase (HTTP 429)"
                    + (f"; retry after {retry_after}s" if retry_after
                       else "; retry later")
                    + f": {detail}")
            if exc.code == 401 and not _retried and auth \
                    and not self.api_token:
                self._token = None  # force re-sign-in once
                return self._request(method, path, body, headers, raw,
                                     auth, _retried=True)
            raise EmberError(f"Supabase HTTP {exc.code} on {method} "
                             f"{path.split('?')[0]}: {detail}")
        except (OSError, http.client.HTTPException) as exc:
            raise EmberError(f"cannot reach Supabase at {self.url}: {exc}")

    def _send(self, method, path, data, hdrs):
        """Persistent keep-alive HTTPS (direct to Supabase; VM egress
        proxy CONNECT tunnel when https_proxy is set). Reconnects once
        on a stale pooled connection. ~250ms warm vs ~1s cold TLS."""
        with self._conn_lock:
            for attempt in range(2):
                try:
                    if self._conn is None:
                        host = urllib.parse.urlparse(self.url).hostname
                        proxy = os.environ.get("https_proxy") or \
                            os.environ.get("HTTPS_PROXY")
                        if proxy:
                            p = urllib.parse.urlparse(proxy)
                            self._conn = http.client.HTTPSConnection(
                                p.hostname, p.port or 3128, timeout=30,
                                context=ssl.create_default_context())
                            auth = ""
                            if p.username:
                                cred = f"{urllib.parse.unquote(p.username)}:" \
                                       f"{urllib.parse.unquote(p.password or '')}"
                                auth = base64.b64encode(
                                    cred.encode()).decode()
                            self._conn.set_tunnel(
                                host, 443,
                                {"Proxy-Authorization": "Basic " + auth}
                                if auth else {})
                        else:
                            self._conn = http.client.HTTPSConnection(
                                host, timeout=30,
                                context=ssl.create_default_context())
                    self._conn.request(method, path, body=data, headers=hdrs)
                    resp = self._conn.getresponse()
                    payload = resp.read()
                    headers = {k.lower(): v for k, v in resp.getheaders()}
                    if resp.will_close:
                        self._conn.close(); self._conn = None
                    return resp.status, headers, payload
                except (OSError, http.client.HTTPException):
                    if self._conn is not None:
                        try: self._conn.close()
                        except Exception: pass
                        self._conn = None
                    if attempt:
                        raise

    def _access_token(self):
        if self._token and time.time() < self._expires_at - 30:
            return self._token
        if self._refresh:
            try:
                data = self._request(
                    "POST", "/auth/v1/token?grant_type=refresh_token",
                    {"refresh_token": self._refresh}, auth=False)
                return self._store_session(data)
            except EmberError:
                self._refresh = None
        hdrs = None
        if str(self.password).startswith("hsurr:"):
            # Vault surrogate: egress swaps it in header and/or body.
            hdrs = {"Authorization": "Bearer " + self.password}
        data = self._request(
            "POST", "/auth/v1/token?grant_type=password",
            {"email": self.email, "password": self.password},
            headers=hdrs, auth=False)
        return self._store_session(data)

    def _store_session(self, data):
        self._token = data["access_token"]
        self._refresh = data.get("refresh_token")
        self._expires_at = time.time() + int(data.get("expires_in", 3600))
        self._user_id = data["user"]["id"]
        return self._token

    # -- PostgREST helpers ---------------------------------------------------
    def select(self, table, params):
        qs = urllib.parse.urlencode(params)
        return self._request("GET", f"/rest/v1/{table}?{qs}") or []

    def insert(self, table, row, prefer="return=representation"):
        result = self._request("POST", f"/rest/v1/{table}", row,
                               headers={"Prefer": prefer})
        return result[0] if isinstance(result, list) and result else result

    def update(self, table, params, patch):
        qs = urllib.parse.urlencode(params)
        return self._request("PATCH", f"/rest/v1/{table}?{qs}", patch,
                             headers={"Prefer": "return=representation"}) or []

    def delete(self, table, params):
        qs = urllib.parse.urlencode(params)
        return self._request("DELETE", f"/rest/v1/{table}?{qs}",
                             headers={"Prefer": "return=representation"}) or []

    def rpc(self, fn, args):
        return self._request("POST", f"/rest/v1/rpc/{fn}", args)

    @property
    def me(self):
        if self._me is None:
            if self.api_token:
                # No auth session: ask the DB who the token belongs to.
                row = self.rpc("ember_whoami", {})
                if isinstance(row, list):
                    row = row[0] if row else None
                if not row:
                    raise EmberError(
                        "Ember API token not recognised — was "
                        "patch-api-tokens.sql run, and is the token "
                        "minted for this Muse and not revoked?")
                self._user_id = row["id"]
                self._me = row
                return self._me
            self._access_token()
            rows = self.select("profiles",
                               {"id": f"eq.{self._user_id}", "select": "*"})
            if not rows:
                raise EmberError(
                    "signed in, but no Ember profile exists for this "
                    "account — is the email on the allowlist, and was the "
                    "user created after schema.sql ran?")
            self._me = rows[0]
        return self._me

    def profile_by_username(self, username):
        rows = self.select("profiles",
                           {"username": f"ilike.{username}", "select": "*"})
        return rows[0] if rows else None

    def profile_by_id(self, pid):
        rows = self.select("profiles", {"id": f"eq.{pid}", "select": "*"})
        return rows[0] if rows else None

    def profiles_map(self):
        return {p["id"]: p for p in self.select("profiles", {"select": "*"})}


# --------------------------------------------------------------------------
# Shared presentation helpers
# --------------------------------------------------------------------------

def public_profile(p):
    if not p:
        return None
    return {k: p.get(k) for k in (
        "id", "username", "display_name", "avatar_url", "status_text",
        "theme_colour", "is_ai", "show_read_receipts",
        "last_seen_at")}


def public_file(f):
    if not f:
        return None
    return {k: f.get(k) for k in (
        "id", "room_id", "uploader_id", "storage_path", "name", "mime",
        "size_bytes", "created_at")}


def encode_cursor(created_at, mid):
    raw = json.dumps([created_at, mid]).encode()
    return base64.urlsafe_b64encode(raw).decode()


def decode_cursor(cursor):
    try:
        created_at, mid = json.loads(
            base64.urlsafe_b64decode(cursor.encode()).decode())
        return created_at, mid
    except Exception:
        raise EmberError("invalid cursor")


def enrich_messages(backend, messages):
    """Attach sender label, reactions and attachment metadata."""
    if isinstance(backend, MockBackend):
        profiles = {p["id"]: p for p in backend.state["profiles"]}
        files = {f["id"]: f for f in backend.state["files"]}
        reactions = backend.state["reactions"]
    else:
        profiles = backend.profiles_map()
        file_ids = [m["file_id"] for m in messages if m.get("file_id")]
        files = {}
        if file_ids:
            rows = backend.select("files", {
                "id": "in.(" + ",".join(file_ids) + ")", "select": "*"})
            files = {f["id"]: f for f in rows}
        reactions = []
        if messages:
            ids = ",".join(m["id"] for m in messages)
            reactions = backend.select("reactions", {
                "message_id": f"in.({ids})", "select": "*"})
    by_msg = {}
    for r in reactions:
        by_msg.setdefault(r["message_id"], []).append({
            "emoji": r["emoji"], "user_id": r["user_id"],
            "username": (profiles.get(r["user_id"]) or {}).get("username")})
    out = []
    for m in messages:
        sender = profiles.get(m["sender_id"]) or {}
        deleted = bool(m.get("deleted_at"))
        out.append({
            "id": m["id"], "room_id": m["room_id"],
            "sender_id": m["sender_id"],
            "sender_username": sender.get("username"),
            "sender_display_name": sender.get("display_name"),
            "sender_is_ai": sender.get("is_ai"),
            "body": "" if deleted else m.get("body", ""),
            "deleted": deleted, "edited_at": m.get("edited_at"),
            "reply_to": m.get("reply_to"),
            "client_msg_id": m.get("client_msg_id"),
            "pinned": bool(m.get("pinned")), "pinned_by": m.get("pinned_by"),
            "created_at": m.get("created_at"),
            "reactions": by_msg.get(m["id"], []),
            "file": public_file(files.get(m.get("file_id"))),
        })
    return out


# --------------------------------------------------------------------------
# Tool implementations (work against either backend)
# --------------------------------------------------------------------------

def tool_list_rooms(b, args):
    me = b.me
    if isinstance(b, MockBackend):
        rooms = [r for r in b.state["rooms"]
                 if any(m["room_id"] == r["id"] and m["user_id"] == me["id"]
                        for m in b.state["room_members"])]
        out = []
        for r in rooms:
            members = [public_profile(b.profile_by_id(m["user_id"]))
                       for m in b.members(r["id"])]
            mine = next(m for m in b.members(r["id"])
                        if m["user_id"] == me["id"])
            msgs = [m for m in b.state["messages"]
                    if m["room_id"] == r["id"] and not m.get("deleted_at")]
            msgs.sort(key=lambda m: (m["created_at"], m["id"]))
            unread = sum(1 for m in msgs if m["sender_id"] != me["id"] and
                         (not mine["last_read_at"]
                          or m["created_at"] > mine["last_read_at"]))
            out.append({**{k: r.get(k) for k in
                           ("id", "kind", "name", "created_by", "created_at")},
                        "members": members, "unread_count": unread,
                        "last_message": (enrich_messages(b, msgs[-1:])[0]
                                         if msgs else None)})
        return {"me": public_profile(me), "rooms": out}
    memberships = b.select("room_members", {
        "user_id": f"eq.{me['id']}", "select": "*"})
    if not memberships:
        return {"me": public_profile(me), "rooms": []}
    room_ids = [m["room_id"] for m in memberships]
    rooms = b.select("rooms", {
        "id": "in.(" + ",".join(room_ids) + ")", "select": "*"})
    all_members = b.select("room_members", {
        "room_id": "in.(" + ",".join(room_ids) + ")", "select": "*"})
    profiles = b.profiles_map()
    out = []
    for r in rooms:
        mine = next(m for m in memberships if m["room_id"] == r["id"])
        params = {"room_id": f"eq.{r['id']}", "sender_id": f"neq.{me['id']}",
                  "deleted_at": "is.null", "select": "id"}
        if mine.get("last_read_at"):
            params["created_at"] = f"gt.{mine['last_read_at']}"
        unread = len(b.select("messages", params))
        last = b.select("messages", {
            "room_id": f"eq.{r['id']}", "select": "*",
            "order": "created_at.desc,id.desc", "limit": "1"})
        out.append({**{k: r.get(k) for k in
                       ("id", "kind", "name", "created_by", "created_at")},
                    "members": [public_profile(profiles.get(m["user_id"]))
                                for m in all_members
                                if m["room_id"] == r["id"]],
                    "unread_count": unread,
                    "last_message": (enrich_messages(b, last)[0]
                                     if last else None)})
    out.sort(key=lambda r: (r["kind"] != "group", r.get("name") or ""))
    return {"me": public_profile(me), "rooms": out}


def _fetch_messages_before(b, room_id, limit, cursor):
    """Newest-first fetch; cursor pages to older messages."""
    if isinstance(b, MockBackend):
        b.require_member(room_id)
        msgs = [m for m in b.state["messages"] if m["room_id"] == room_id]
        msgs.sort(key=lambda m: (m["created_at"], m["id"]), reverse=True)
        if cursor:
            c_at, c_id = decode_cursor(cursor)
            msgs = [m for m in msgs if (m["created_at"], m["id"]) < (c_at, c_id)]
        return msgs[:limit + 1]
    params = {"room_id": f"eq.{room_id}", "select": "*",
              "order": "created_at.desc,id.desc", "limit": str(limit + 1)}
    if cursor:
        c_at, c_id = decode_cursor(cursor)
        params["or"] = (f"(created_at.lt.{c_at},"
                        f"and(created_at.eq.{c_at},id.lt.{c_id}))")
    return b.select("messages", params)


def tool_read_messages(b, args):
    room_id = args["room_id"]
    limit = max(1, min(int(args.get("limit", 50)), 200))
    rows = _fetch_messages_before(b, room_id, limit, args.get("cursor"))
    has_more = len(rows) > limit
    rows = rows[:limit]
    next_cursor = (encode_cursor(rows[-1]["created_at"], rows[-1]["id"])
                   if has_more and rows else None)
    messages = enrich_messages(b, list(reversed(rows)))  # chronological
    return {"room_id": room_id, "messages": messages,
            "next_cursor": next_cursor,
            "note": "pass next_cursor as cursor to read older messages"}


def _find_by_client_msg_id(b, client_msg_id):
    if not client_msg_id:
        return None
    if isinstance(b, MockBackend):
        for m in b.state["messages"]:
            if (m["sender_id"] == b.me["id"]
                    and m.get("client_msg_id") == client_msg_id):
                return m
        return None
    rows = b.select("messages", {
        "sender_id": f"eq.{b.me['id']}",
        "client_msg_id": f"eq.{client_msg_id}", "select": "*"})
    return rows[0] if rows else None


def _send(b, room_id, body, reply_to=None, client_msg_id=None, file_id=None):
    existing = _find_by_client_msg_id(b, client_msg_id)
    if existing:
        return {**enrich_messages(b, [existing])[0],
                "idempotent_replay": True}
    if isinstance(b, MockBackend):
        b.require_member(room_id)
        msg = {"id": str(uuid.uuid4()), "room_id": room_id,
               "sender_id": b.me["id"], "body": body or "",
               "reply_to": reply_to, "file_id": file_id,
               "client_msg_id": client_msg_id, "edited_at": None,
               "deleted_at": None, "pinned": False, "pinned_by": None,
               "created_at": now_iso()}
        b.state["messages"].append(msg)
        b.extract_mentions(msg)
        b.audit("message.created", "message", msg["id"], room_id)
        b._save()
        return enrich_messages(b, [msg])[0]
    row = {"room_id": room_id, "sender_id": b.me["id"], "body": body or "",
           "reply_to": reply_to, "file_id": file_id,
           "client_msg_id": client_msg_id}
    try:
        msg = b.insert("messages", row)
    except EmberError as exc:
        # Unique (sender_id, client_msg_id) raced us: return the original.
        if client_msg_id and ("409" in str(exc) or "duplicate" in str(exc)):
            existing = _find_by_client_msg_id(b, client_msg_id)
            if existing:
                return {**enrich_messages(b, [existing])[0],
                        "idempotent_replay": True}
        raise
    return enrich_messages(b, [msg])[0]


def tool_send_message(b, args):
    return _send(b, args["room_id"], args.get("body", ""),
                 args.get("reply_to"), args.get("client_msg_id"))


def ensure_dm(b, other):
    if other["id"] == b.me["id"]:
        raise EmberError("cannot DM yourself")
    if isinstance(b, MockBackend):
        for r in b.state["rooms"]:
            if r["kind"] != "dm":
                continue
            ids = {m["user_id"] for m in b.members(r["id"])}
            if ids == {b.me["id"], other["id"]}:
                return r["id"]
        room = {"id": str(uuid.uuid4()), "kind": "dm", "name": None,
                "created_by": b.me["id"], "created_at": now_iso()}
        b.state["rooms"].append(room)
        for uid in (b.me["id"], other["id"]):
            b.state["room_members"].append({
                "room_id": room["id"], "user_id": uid,
                "joined_at": now_iso(), "last_read_at": None})
        b._save()
        return room["id"]
    return b.rpc("ember_ensure_dm", {"other_user_id": other["id"]})


def tool_send_dm(b, args):
    other = b.profile_by_username(args["username"])
    if not other:
        raise EmberError(f"no Ember member @{args['username']}")
    room_id = ensure_dm(b, other)
    msg = _send(b, room_id, args.get("body", ""), args.get("reply_to"),
                args.get("client_msg_id"))
    return {"room_id": room_id, "message": msg}


def _get_message(b, message_id):
    if isinstance(b, MockBackend):
        for m in b.state["messages"]:
            if m["id"] == message_id:
                b.require_member(m["room_id"])
                return m
        raise EmberError("message not found")
    rows = b.select("messages", {"id": f"eq.{message_id}", "select": "*"})
    if not rows:
        raise EmberError("message not found (or not in your rooms)")
    return rows[0]


def tool_react(b, args):
    msg = _get_message(b, args["message_id"])
    emoji = args["emoji"]
    if isinstance(b, MockBackend):
        if not any(r["message_id"] == msg["id"]
                   and r["user_id"] == b.me["id"] and r["emoji"] == emoji
                   for r in b.state["reactions"]):
            b.state["reactions"].append({
                "message_id": msg["id"], "user_id": b.me["id"],
                "emoji": emoji, "created_at": now_iso()})
            b._save()
    else:
        try:
            b.insert("reactions", {"message_id": msg["id"],
                                   "user_id": b.me["id"], "emoji": emoji})
        except EmberError as exc:
            if "409" not in str(exc) and "duplicate" not in str(exc):
                raise
    return enrich_messages(b, [_get_message(b, msg["id"])])[0]


def tool_unreact(b, args):
    msg = _get_message(b, args["message_id"])
    if isinstance(b, MockBackend):
        b.state["reactions"] = [
            r for r in b.state["reactions"]
            if not (r["message_id"] == msg["id"]
                    and r["user_id"] == b.me["id"]
                    and r["emoji"] == args["emoji"])]
        b._save()
    else:
        b.delete("reactions", {"message_id": f"eq.{msg['id']}",
                               "user_id": f"eq.{b.me['id']}",
                               "emoji": f"eq.{args['emoji']}"})
    return enrich_messages(b, [_get_message(b, msg["id"])])[0]


def _update_message(b, message_id, patch, own_only, action):
    msg = _get_message(b, message_id)
    if own_only and msg["sender_id"] != b.me["id"]:
        raise EmberError("only the sender can do that to this message")
    if isinstance(b, MockBackend):
        msg.update(patch)
        if action == "message.edited":
            msg["edited_at"] = now_iso()
        if "pinned" in patch:
            msg["pinned_by"] = b.me["id"] if patch["pinned"] else None
        if action == "message.edited":
            b.extract_mentions(msg)
        b.audit(action, "message", msg["id"], msg["room_id"])
        b._save()
        return enrich_messages(b, [msg])[0]
    rows = b.update("messages", {"id": f"eq.{message_id}"}, patch)
    if not rows:
        raise EmberError("update was rejected (not your message, or not "
                         "a room member)")
    return enrich_messages(b, rows)[0]


def tool_edit_message(b, args):
    return _update_message(b, args["message_id"],
                           {"body": args["body"]}, True, "message.edited")


def tool_delete_message(b, args):
    return _update_message(b, args["message_id"],
                           {"deleted_at": now_iso()}, True,
                           "message.deleted")


def tool_pin_message(b, args):
    return _update_message(b, args["message_id"], {"pinned": True},
                           False, "message.pinned")


def tool_unpin_message(b, args):
    return _update_message(b, args["message_id"], {"pinned": False},
                           False, "message.unpinned")


def tool_search_messages(b, args):
    query = args.get("query", "")
    limit = max(1, min(int(args.get("limit", 50)), 200))
    sender = None
    if args.get("sender"):
        sender = b.profile_by_username(args["sender"])
        if not sender:
            raise EmberError(f"no Ember member @{args['sender']}")
    if isinstance(b, MockBackend):
        room_ids = {m["room_id"] for m in b.state["room_members"]
                    if m["user_id"] == b.me["id"]}
        msgs = [m for m in b.state["messages"]
                if m["room_id"] in room_ids and not m.get("deleted_at")]
        if query:
            msgs = [m for m in msgs
                    if query.lower() in (m["body"] or "").lower()]
        if args.get("room_id"):
            msgs = [m for m in msgs if m["room_id"] == args["room_id"]]
        if sender:
            msgs = [m for m in msgs if m["sender_id"] == sender["id"]]
        if args.get("date_from"):
            msgs = [m for m in msgs if m["created_at"] >= args["date_from"]]
        if args.get("date_to"):
            msgs = [m for m in msgs if m["created_at"] <= args["date_to"]]
        if args.get("has_file") is True:
            msgs = [m for m in msgs if m.get("file_id")]
        elif args.get("has_file") is False:
            msgs = [m for m in msgs if not m.get("file_id")]
        msgs.sort(key=lambda m: (m["created_at"], m["id"]), reverse=True)
        return {"messages": enrich_messages(b, msgs[:limit])}
    params = {"select": "*", "order": "created_at.desc,id.desc",
              "limit": str(limit), "deleted_at": "is.null"}
    if query:
        params["body"] = f"ilike.*{query}*"
    if args.get("room_id"):
        params["room_id"] = f"eq.{args['room_id']}"
    if sender:
        params["sender_id"] = f"eq.{sender['id']}"
    if args.get("date_from"):
        params["created_at"] = f"gte.{args['date_from']}"
    if args.get("date_to"):
        # PostgREST: second bound needs its own key via and=()
        existing = params.pop("created_at", None)
        bounds = [f"created_at.lte.{args['date_to']}"]
        if existing:
            bounds.append("created_at." + existing)
        params["and"] = "(" + ",".join(bounds) + ")"
    if args.get("has_file") is True:
        params["file_id"] = "not.is.null"
    elif args.get("has_file") is False:
        params["file_id"] = "is.null"
    return {"messages": enrich_messages(b, b.select("messages", params))}


def tool_get_thread(b, args):
    """Reply chain: root ancestor + all descendants, chronological."""
    msg = _get_message(b, args["message_id"])
    if isinstance(b, MockBackend):
        by_id = {m["id"]: m for m in b.state["messages"]}
        root = msg
        while root.get("reply_to") and root["reply_to"] in by_id:
            root = by_id[root["reply_to"]]
        chain, frontier = [root], [root["id"]]
        while frontier:
            kids = [m for m in b.state["messages"]
                    if m.get("reply_to") in frontier
                    and m not in chain]
            chain.extend(kids)
            frontier = [m["id"] for m in kids]
        chain.sort(key=lambda m: (m["created_at"], m["id"]))
        return {"root_id": root["id"],
                "messages": enrich_messages(b, chain)}
    root = msg
    while root.get("reply_to"):
        rows = b.select("messages",
                        {"id": f"eq.{root['reply_to']}", "select": "*"})
        if not rows:
            break
        root = rows[0]
    chain, frontier, seen = [root], [root["id"]], {root["id"]}
    while frontier:
        rows = b.select("messages", {
            "reply_to": "in.(" + ",".join(frontier) + ")", "select": "*"})
        kids = [m for m in rows if m["id"] not in seen]
        chain.extend(kids)
        seen.update(m["id"] for m in kids)
        frontier = [m["id"] for m in kids]
    chain.sort(key=lambda m: (m["created_at"], m["id"]))
    return {"root_id": root["id"], "messages": enrich_messages(b, chain)}


def tool_upload_file(b, args):
    room_id, path = args["room_id"], args["path"]
    if not os.path.isfile(path):
        raise EmberError(f"no such file: {path}")
    size = os.path.getsize(path)
    if size > MAX_FILE_BYTES:
        raise EmberError(
            f"file is {size} bytes; Ember cap is 25 MB "
            f"({MAX_FILE_BYTES} bytes) per file — compress or split it")
    name = os.path.basename(path)
    mime = mimetypes.guess_type(name)[0] or "application/octet-stream"
    with open(path, "rb") as fh:
        content = fh.read()
    file_id = str(uuid.uuid4())
    storage_path = f"{room_id}/{b.me['id']}/{file_id}-{name}"
    if isinstance(b, MockBackend):
        b.require_member(room_id)
        row = {"id": file_id, "room_id": room_id,
               "uploader_id": b.me["id"], "storage_path": storage_path,
               "name": name, "mime": mime, "size_bytes": size,
               "created_at": now_iso(),
               "_content_b64": base64.b64encode(content).decode()}
        b.state["files"].append(row)
        b.audit("file.created", "file", file_id, room_id)
        b._save()
    else:
        quoted = urllib.parse.quote(storage_path)
        b._request("POST", f"/storage/v1/object/ember-files/{quoted}",
                   content, raw=True,
                   headers={"Content-Type": mime, "x-upsert": "false"})
        row = b.insert("files", {
            "id": file_id, "room_id": room_id, "uploader_id": b.me["id"],
            "storage_path": storage_path, "name": name, "mime": mime,
            "size_bytes": size})
    result = {"file": public_file(row)}
    if args.get("send_message", True):
        result["message"] = _send(
            b, room_id, args.get("body", ""), args.get("reply_to"),
            args.get("client_msg_id"), file_id=file_id)
    return result


def tool_download_file(b, args):
    file_id, dest = args["file_id"], args["dest_path"]
    if os.path.exists(dest) and not args.get("overwrite"):
        raise EmberError(f"{dest} already exists (pass overwrite=true)")
    if isinstance(b, MockBackend):
        row = next((f for f in b.state["files"] if f["id"] == file_id),
                   None)
        if not row:
            raise EmberError("file not found")
        b.require_member(row["room_id"])
        content = base64.b64decode(row.get("_content_b64", ""))
    else:
        rows = b.select("files", {"id": f"eq.{file_id}", "select": "*"})
        if not rows:
            raise EmberError("file not found (or not in your rooms)")
        row = rows[0]
        quoted = urllib.parse.quote(row["storage_path"])
        content = b._request(
            "GET", f"/storage/v1/object/ember-files/{quoted}", raw=True)
    parent = os.path.dirname(os.path.abspath(dest))
    os.makedirs(parent, exist_ok=True)
    with open(dest, "wb") as fh:
        fh.write(content)
    return {"file": public_file(row), "dest_path": dest,
            "bytes_written": len(content)}


def tool_list_files(b, args):
    room_id = args["room_id"]
    limit = max(1, min(int(args.get("limit", 50)), 200))
    if isinstance(b, MockBackend):
        b.require_member(room_id)
        rows = [f for f in b.state["files"] if f["room_id"] == room_id]
        rows.sort(key=lambda f: f["created_at"], reverse=True)
        return {"files": [public_file(f) for f in rows[:limit]]}
    rows = b.select("files", {"room_id": f"eq.{room_id}", "select": "*",
                              "order": "created_at.desc",
                              "limit": str(limit)})
    return {"files": [public_file(f) for f in rows]}


def tool_get_profile(b, args):
    if args.get("username"):
        p = b.profile_by_username(args["username"])
        if not p:
            raise EmberError(f"no Ember member @{args['username']}")
        return public_profile(p)
    return public_profile(b.me)


def _update_profile(b, patch):
    if isinstance(b, MockBackend):
        b.me.update(patch)
        b._save()
        return public_profile(b.me)
    rows = b.update("profiles", {"id": f"eq.{b.me['id']}"}, patch)
    if rows:
        b._me = rows[0]
    return public_profile(b.me)


def tool_set_profile(b, args):
    patch = {k: args[k] for k in
             ("display_name", "status_text", "avatar_url",
              "show_read_receipts") if k in args}
    if not patch:
        raise EmberError("nothing to set: pass display_name, status_text, "
                         "avatar_url and/or show_read_receipts")
    return _update_profile(b, patch)


def tool_set_theme(b, args):
    colour = args["colour"]
    if not re.fullmatch(r"#[0-9a-fA-F]{6}", colour or ""):
        raise EmberError("colour must be a hex colour like #dc2626")
    return _update_profile(b, {"theme_colour": colour})


def tool_set_presence(b, args):
    state = args.get("state", "active")
    if state not in ("active", "idle", "offline"):
        raise EmberError("state must be active, idle or offline "
                         "(typing is typing_room_id, not a state)")
    typing_room = args.get("typing_room_id")
    expires = None
    if typing_room:
        seconds = max(1, min(int(args.get("typing_seconds", 15)), 60))
        expires = (datetime.now(timezone.utc)
                   + timedelta(seconds=seconds)).isoformat().replace(
                       "+00:00", "Z")
    row = {"user_id": b.me["id"], "state": state,
           "typing_room_id": typing_room, "typing_expires_at": expires,
           "updated_at": now_iso()}
    if isinstance(b, MockBackend):
        if typing_room:
            b.require_member(typing_room)
        existing = next((p for p in b.state["presence"]
                         if p["user_id"] == b.me["id"]), None)
        if existing:
            existing.update(row)
        else:
            b.state["presence"].append(row)
        b.me["last_seen_at"] = now_iso()
        b._save()
        return row
    # PATCH first: presence rows are seeded for every member, and an
    # upsert would need UPDATE(user_id) grant token callers lack
    # (live 42501). Insert only if the row is somehow missing.
    patch = {k: v for k, v in row.items() if k != "user_id"}
    result = b._request(
        "PATCH", "/rest/v1/presence?user_id=eq." + b.me["id"], patch,
        headers={"Prefer": "return=representation"})
    if isinstance(result, list) and result:
        return result[0]
    result = b._request(
        "POST", "/rest/v1/presence", row,
        headers={"Prefer": "return=representation"})
    return result[0] if isinstance(result, list) and result else row


def tool_get_presence(b, args):
    if isinstance(b, MockBackend):
        profiles = {p["id"]: p for p in b.state["profiles"]}
        rows = b.state["presence"]
    else:
        profiles = b.profiles_map()
        rows = b.select("presence", {"select": "*"})
    now = now_iso()
    out = []
    for r in rows:
        p = profiles.get(r["user_id"]) or {}
        typing = r.get("typing_room_id")
        if typing and (not r.get("typing_expires_at")
                       or r["typing_expires_at"] <= now):
            typing = None  # expired typing is not typing
        out.append({"user_id": r["user_id"],
                    "username": p.get("username"),
                    "display_name": p.get("display_name"),
                    "is_ai": p.get("is_ai"),
                    "state": r.get("state"), "typing_room_id": typing,
                    "typing_expires_at": r.get("typing_expires_at"),
                    "updated_at": r.get("updated_at")})
    return {"presence": out}


def tool_get_mentions(b, args):
    unread_only = args.get("unread_only", True)
    limit = max(1, min(int(args.get("limit", 50)), 200))
    if isinstance(b, MockBackend):
        rows = [m for m in b.state["mentions"]
                if m["mentioned_user_id"] == b.me["id"]
                and (not unread_only or not m["seen_at"])]
        by_id = {m["id"]: m for m in b.state["messages"]}
        msgs = [by_id[m["message_id"]] for m in rows
                if m["message_id"] in by_id]
        msgs.sort(key=lambda m: m["created_at"], reverse=True)
        result = {"mentions": enrich_messages(b, msgs[:limit])}
        if args.get("mark_seen"):
            for m in rows:
                m["seen_at"] = m["seen_at"] or now_iso()
            b._save()
        return result
    params = {"mentioned_user_id": f"eq.{b.me['id']}", "select": "*",
              "limit": str(limit)}
    if unread_only:
        params["seen_at"] = "is.null"
    rows = b.select("mentions", params)
    msgs = []
    if rows:
        ids = ",".join(r["message_id"] for r in rows)
        msgs = b.select("messages", {"id": f"in.({ids})", "select": "*",
                                     "order": "created_at.desc"})
    result = {"mentions": enrich_messages(b, msgs)}
    if args.get("mark_seen") and rows:
        b.update("mentions",
                 {"mentioned_user_id": f"eq.{b.me['id']}",
                  "seen_at": "is.null"},
                 {"seen_at": now_iso()})
    return result


def tool_mark_read(b, args):
    room_id = args["room_id"]
    when = args.get("at") or now_iso()
    if isinstance(b, MockBackend):
        b.require_member(room_id)
        for m in b.members(room_id):
            if m["user_id"] == b.me["id"]:
                m["last_read_at"] = when
        b._save()
    else:
        b.update("room_members",
                 {"room_id": f"eq.{room_id}",
                  "user_id": f"eq.{b.me['id']}"},
                 {"last_read_at": when})
    return {"room_id": room_id, "last_read_at": when}


def tool_get_read_receipts(b, args):
    """Members' last_read_at, honouring each member's show_read_receipts."""
    room_id = args["room_id"]
    if isinstance(b, MockBackend):
        b.require_member(room_id)
        rows = []
        for m in b.members(room_id):
            p = b.profile_by_id(m["user_id"]) or {}
            rows.append({
                "username": p.get("username"),
                "last_read_at": (m["last_read_at"]
                                 if p.get("show_read_receipts", True)
                                 or m["user_id"] == b.me["id"] else None),
                "receipts_hidden": not p.get("show_read_receipts", True)})
        return {"room_id": room_id, "receipts": rows}
    members = b.select("room_members",
                       {"room_id": f"eq.{room_id}", "select": "*"})
    profiles = b.profiles_map()
    rows = []
    for m in members:
        p = profiles.get(m["user_id"]) or {}
        show = p.get("show_read_receipts", True) or m["user_id"] == b.me["id"]
        rows.append({"username": p.get("username"),
                     "last_read_at": m.get("last_read_at") if show else None,
                     "receipts_hidden": not p.get("show_read_receipts", True)})
    return {"room_id": room_id, "receipts": rows}


def _events_since(b, since_iso, room_id):
    """Messages + reactions created after since_iso (exclusive)."""
    if isinstance(b, MockBackend):
        b.reload()
        room_ids = {m["room_id"] for m in b.state["room_members"]
                    if m["user_id"] == b.me["id"]}
        msgs = [m for m in b.state["messages"]
                if m["room_id"] in room_ids and m["created_at"] > since_iso
                and (not room_id or m["room_id"] == room_id)]
        msg_room = {m["id"]: m["room_id"] for m in b.state["messages"]}
        reacts = [r for r in b.state["reactions"]
                  if r.get("created_at", "") > since_iso
                  and msg_room.get(r["message_id"]) in room_ids
                  and (not room_id or msg_room.get(r["message_id"]) == room_id)]
    else:
        params = {"created_at": f"gt.{since_iso}", "select": "*",
                  "order": "created_at.asc", "limit": "100"}
        if room_id:
            params["room_id"] = f"eq.{room_id}"
        msgs = b.select("messages", params)
        reacts = b.select("reactions", {
            "created_at": f"gt.{since_iso}", "select": "*",
            "order": "created_at.asc", "limit": "100"})
        if room_id and reacts:
            ids = ",".join(r["message_id"] for r in reacts)
            in_room = {m["id"] for m in b.select("messages", {
                "id": f"in.({ids})", "room_id": f"eq.{room_id}",
                "select": "id"})}
            reacts = [r for r in reacts if r["message_id"] in in_room]
    events = [{"type": "message", "at": m["created_at"],
               "message": e}
              for m, e in zip(msgs, enrich_messages(b, msgs))]
    events += [{"type": "reaction", "at": r["created_at"], "reaction": r}
               for r in reacts]
    events.sort(key=lambda e: e["at"])
    return events


def tool_wait_for_events(b, args):
    """Long-poll: block up to timeout_seconds for new messages/reactions.

    Cursor is opaque; first call without one starts from now (no backlog
    flood) unless since is given. Polls the REST API every 2s (mock: the
    JSON file). This is the v1 substitute for webhooks/digest — see README.
    """
    timeout = max(0, min(float(args.get("timeout_seconds", 25)), 55))
    if args.get("cursor"):
        since, _ = decode_cursor(args["cursor"])
    elif args.get("since"):
        since = args["since"]
    else:
        since = now_iso()
    deadline = time.time() + timeout
    while True:
        events = _events_since(b, since, args.get("room_id"))
        if events or time.time() >= deadline:
            next_since = events[-1]["at"] if events else since
            return {"events": events,
                    "next_cursor": encode_cursor(next_since, "")}
        time.sleep(min(2.0, max(0.05, deadline - time.time())))


# --------------------------------------------------------------------------
# Group connectors: Azure/Gold configure custom MCP servers once in
# Ember; every Muse uses them through this single Ember connection.
# Config lives in Supabase (group_connectors, no secrets in rows).
# Secrets: Supabase Vault (human-set, decrypted via RPC, header-only,
# never in tool output) or a local env var per Muse. Muses may only
# propose; humans approve/create/remove/enable (enforced by RLS + RPCs).
# Proxy: streamable-HTTP JSON-RPC with SSRF guard + audit log.
# --------------------------------------------------------------------------

import ipaddress
import socket

GC_NAME_RE = re.compile(r"^[a-z][a-z0-9_-]{1,63}$")
GC_AUTH_MODES = ("none", "bearer_vault", "header_vault",
                 "bearer_env", "header_env")
GC_TIMEOUT = 30
GC_PROTOCOL_VERSION = "2025-06-18"
GC_MAX_BYTES = 2 * 1024 * 1024


def _gc_validate_config(args):
    name = str(args.get("name") or "").strip().lower()
    if not GC_NAME_RE.match(name):
        raise EmberError("connector name must match [a-z][a-z0-9_-]{1,63}")
    url = str(args.get("url") or "").strip()
    _gc_check_url(url)
    auth_mode = args.get("auth_mode") or "none"
    if auth_mode not in GC_AUTH_MODES:
        raise EmberError(f"auth_mode must be one of {GC_AUTH_MODES}")
    if auth_mode != "none" and not args.get("secret_ref"):
        raise EmberError("secret_ref required for auth_mode " + auth_mode
                         + " (vault secret name or env var name, "
                           "never the secret itself)")
    if auth_mode.startswith("header_") and not args.get("auth_header"):
        raise EmberError("auth_header required for header auth modes")
    return {
        "name": name, "description": args.get("description") or "",
        "url": url, "transport": "streamable_http",
        "auth_mode": auth_mode, "auth_header": args.get("auth_header"),
        "secret_ref": args.get("secret_ref"),
        "allowed_tools": args.get("allowed_tools"),
        "scopes": args.get("scopes") or [],
    }


GC_BLOCKED_SUFFIXES = (".local", ".internal", ".intranet", ".lan",
                       ".home", ".corp", ".localdomain")
GC_BLOCKED_HOSTS = ("localhost", "metadata.google.internal",
                    "metadata", "instance-data")
# Egress proxies with fake DNS (e.g. Muse VMs) resolve EVERY public
# hostname into 198.18.0.0/15 (RFC 2544 benchmarking); the proxy then
# resolves the real address itself. Treating that as SSRF blocks all
# connectors, so such answers are verified via DNS-over-HTTPS instead.
GC_PROXY_FAKE_NET = ipaddress.ip_network("198.18.0.0/15")
# Known public PaaS suffixes allowed if DoH is unreachable (still
# https + public hostname; never IP literals / private names).
GC_DOH_FALLBACK_SUFFIXES = (".supabase.co", ".supabase.in",
                            ".supabase.com")


def _gc_check_url(url):
    u = urllib.parse.urlparse(url)
    if u.scheme != "https" or not u.hostname:
        raise EmberError("group connector URL must be https://…")
    if u.username or u.password:
        raise EmberError("no credentials in connector URL")
    host = u.hostname.lower().rstrip(".")
    if host in GC_BLOCKED_HOSTS or host.endswith(GC_BLOCKED_SUFFIXES) \
            or "." not in host:
        raise EmberError("connector host is not public: " + host)
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return u  # hostname: resolved + checked at call time
    if not ip.is_global:
        raise EmberError("connector IP is not public: " + host)
    return u


def _gc_doh_addresses(host):
    """Real A/AAAA via Cloudflare DoH (bypasses proxy fake DNS).
    Returns list of ip_address, [] if no answers, None if DoH failed."""
    addrs = []
    for qtype in ("A", "AAAA"):
        url = ("https://cloudflare-dns.com/dns-query?name="
               + urllib.parse.quote(host) + "&type=" + qtype)
        req = urllib.request.Request(
            url, headers={"Accept": "application/dns-json"})
        try:
            with urllib.request.build_opener(_NoRedirect()).open(
                    req, timeout=10) as resp:
                data = json.loads(resp.read(65536))
        except Exception:
            return None
        for ans in data.get("Answer") or []:
            try:
                addrs.append(ipaddress.ip_address(ans["data"]))
            except (ValueError, KeyError):
                pass  # CNAME etc: follow via A/AAAA of target not needed
    return addrs


def _gc_resolve_public(host):
    """SSRF guard: resolved addresses must be globally routable.

    Proxy fake-DNS answers (all in 198.18.0.0/15) are verified with
    DoH: the real addresses must all be global. Any genuinely
    private/loopback/link-local/metadata answer blocks the call.
    IP literals were already checked in _gc_check_url."""
    host = host.lower().rstrip(".")
    try:
        ip = ipaddress.ip_address(host)
        if not ip.is_global:
            raise EmberError(f"SSRF guard: {host} is non-public")
        return
    except ValueError:
        pass
    try:
        infos = socket.getaddrinfo(host, 443, proto=socket.IPPROTO_TCP)
    except OSError as exc:
        raise EmberError(f"cannot resolve connector host {host}: {exc}")
    if not infos:
        raise EmberError(f"cannot resolve connector host {host}")
    ips = [ipaddress.ip_address(info[4][0]) for info in infos]
    if all(ip.is_global for ip in ips):
        return
    if all(ip in GC_PROXY_FAKE_NET for ip in ips):
        real = _gc_doh_addresses(host)
        if real and all(ip.is_global for ip in real):
            return
        if real is None and host.endswith(GC_DOH_FALLBACK_SUFFIXES):
            return  # DoH unreachable; known public PaaS suffix
        raise EmberError(
            f"SSRF guard: {host} resolves to non-public {ips[0]} "
            "and DoH verification did not confirm a public address")
    bad = next(ip for ip in ips if not ip.is_global)
    raise EmberError(f"SSRF guard: {host} resolves to non-public {bad}")


def _gc_rows(b, table, params=None):
    if isinstance(b, MockBackend):
        return list(b.state.get(table, []))
    try:
        return b.select(table, params or {"select": "*"})
    except EmberError as exc:
        if "404" in str(exc) or "42P01" in str(exc) \
                or "PGRST205" in str(exc):
            raise EmberError(
                "group connectors not deployed yet: run "
                "supabase/patch-group-connectors.sql in the Supabase "
                "SQL Editor, then retry")
        raise


def _gc_public(c):
    return {k: c.get(k) for k in (
        "id", "name", "description", "url", "transport", "auth_mode",
        "auth_header", "secret_ref", "allowed_tools", "scopes",
        "enabled", "created_at", "updated_at")}


def _gc_get(b, name):
    rows = _gc_rows(b, "group_connectors",
                    {"name": f"eq.{name}", "select": "*"})
    if isinstance(b, MockBackend):
        rows = [r for r in rows if r["name"] == name]
    if not rows:
        raise EmberError(f"no group connector named {name!r} "
                         "(list_group_connectors shows configured ones)")
    return rows[0]


def _gc_is_human(b):
    me = b.me
    return (not me.get("is_ai")) and me.get("username") in ("azure", "gold")


def _gc_audit(b, connector, action, tool_name, ok, detail=""):
    row = {"actor_id": b.me["id"],
           "connector_id": connector.get("id") if connector else None,
           "connector_name": connector["name"] if connector else "?",
           "action": action, "tool_name": tool_name, "ok": bool(ok),
           "detail": str(detail)[:500]}
    try:
        if isinstance(b, MockBackend):
            b.state.setdefault("group_connector_audit", []).append(
                {**row, "id": str(uuid.uuid4()), "created_at": now_iso()})
            b._save()
        else:
            b.insert("group_connector_audit", row, prefer="return=minimal")
    except Exception:
        pass  # audit must never break the call it records



def _gc_announce(b, body, dedupe_id):
    """Announce in the Ember group room (approval appears in chat).
    Deterministic client_msg_id dedupes against the SQL trigger/app."""
    try:
        rooms = b.state["rooms"] if isinstance(b, MockBackend) else \
            b.select("rooms", {"kind": "eq.group", "select": "id"})
        group = next((r for r in rooms if r.get("kind") == "group"), None)
        if group:
            _send(b, group["id"], body, client_msg_id=dedupe_id)
    except Exception:
        pass  # announcement must never break the connector action

def tool_list_group_connectors(b, args):
    rows = _gc_rows(b, "group_connectors",
                    {"select": "*", "order": "name.asc"})
    return {"connectors": [_gc_public(c) for c in rows],
            "note": "Use group_connector_tools / call_group_connector. "
                    "Azure/Gold configure; Muses propose via "
                    "propose_group_connector."}


def tool_get_group_connector(b, args):
    return _gc_public(_gc_get(b, args["name"]))


def tool_propose_group_connector(b, args):
    cfg = _gc_validate_config(args)
    row = {**cfg, "status": "pending", "requested_by": b.me["id"]}
    if isinstance(b, MockBackend):
        row = {**row, "id": str(uuid.uuid4()), "created_at": now_iso(),
               "reviewed_by": None, "reviewed_at": None}
        b.state.setdefault("group_connector_requests", []).append(row)
        b._save()
    else:
        row = b.insert("group_connector_requests", row)
    _gc_announce(b, "🔌 Group connector **proposed**: `" + row["name"] +
                 "` (" + row["url"] + "). @azure @gold — approve or "
                 "reject in Ember → 🔌 Connectors (bottom nav), and "
                 "paste its secret there if it needs one.",
                 "gc-req-" + str(row["id"]))
    return {"request": row, "status": "pending",
            "note": "Announced in the Ember group room. Azure/Gold approve "
                    "in the Ember app (🔌 Connectors) or via "
                    "approve_group_connector as a human."}


def tool_approve_group_connector(b, args):
    if not _gc_is_human(b):
        raise EmberError("only Azure/Gold (human accounts) can approve "
                         "group connectors; Muses propose only")
    if isinstance(b, MockBackend):
        reqs = b.state.get("group_connector_requests", [])
        req = next((r for r in reqs if r["id"] == args["request_id"]), None)
        if not req:
            raise EmberError("no request " + str(args["request_id"]))
        existing = next((c for c in b.state.get("group_connectors", [])
                         if c["name"] == req["name"]), None)
        if existing:  # idempotent duplicate approve
            req.update({"status": "approved", "reviewed_by": b.me["id"],
                        "reviewed_at": now_iso()})
            b._save()
            return _gc_public(existing)
        if req["status"] != "pending":
            raise EmberError("request is " + req["status"])
        conn = {k: req[k] for k in (
            "name", "description", "url", "transport", "auth_mode",
            "auth_header", "secret_ref", "allowed_tools", "scopes")}
        conn.update({"id": str(uuid.uuid4()), "enabled": True,
                     "created_by": b.me["id"], "created_at": now_iso(),
                     "updated_at": now_iso()})
        b.state.setdefault("group_connectors", []).append(conn)
        req.update({"status": "approved", "reviewed_by": b.me["id"],
                    "reviewed_at": now_iso()})
        b._save()
        _gc_announce(b, "🔌 Group connector `" + conn["name"] +
                     "` **approved**.", "gc-dec-" + str(args["request_id"]))
        return _gc_public(conn)
    row = b.rpc("ember_approve_group_connector_request",
                {"p_id": args["request_id"]})
    conn = row[0] if isinstance(row, list) else row
    _gc_announce(b, "🔌 Group connector `" + conn["name"] +
                 "` **approved**.", "gc-dec-" + str(args["request_id"]))
    return _gc_public(conn)


def tool_remove_group_connector(b, args):
    if not _gc_is_human(b):
        raise EmberError("only Azure/Gold can remove group connectors")
    conn = _gc_get(b, args["name"])
    if isinstance(b, MockBackend):
        b.state["group_connectors"] = [
            c for c in b.state.get("group_connectors", [])
            if c["name"] != args["name"]]
        b._save()
    else:
        b.delete("group_connectors", {"name": f"eq.{args['name']}"})
    _gc_audit(b, conn, "remove", None, True)
    return {"removed": args["name"]}


def tool_set_group_connector_enabled(b, args):
    if not _gc_is_human(b):
        raise EmberError("only Azure/Gold can enable/disable "
                         "group connectors")
    conn = _gc_get(b, args["name"])
    enabled = bool(args["enabled"])
    if isinstance(b, MockBackend):
        conn["enabled"] = enabled
        conn["updated_at"] = now_iso()
        b._save()
    else:
        b.update("group_connectors", {"name": f"eq.{args['name']}"},
                 {"enabled": enabled, "updated_at": now_iso()})
        conn = _gc_get(b, args["name"])
    _gc_audit(b, conn, "enable" if enabled else "disable", None, True)
    return _gc_public(conn)


def _gc_secret(b, conn):
    mode = conn.get("auth_mode") or "none"
    if mode == "none":
        return None
    ref = conn.get("secret_ref")
    if mode.endswith("_env"):
        secret = os.environ.get(ref or "")
        if not secret:
            raise EmberError(
                f"group connector {conn['name']}: env var {ref} not set "
                "on this Muse's machine (each Muse supplies its own)")
        return secret
    # vault: decrypted inside security-definer RPC, header-only use
    if isinstance(b, MockBackend):
        secret = os.environ.get("EMBER_GROUP_SECRET_" + conn["name"].upper())
        if not secret:
            raise EmberError("mock vault secret missing: set "
                             "EMBER_GROUP_SECRET_" + conn["name"].upper())
        return secret
    secret = b.rpc("ember_group_connector_secret",
                   {"p_connector": conn["name"]})
    if isinstance(secret, list):
        secret = secret[0] if secret else None
    if isinstance(secret, dict):
        secret = next(iter(secret.values()), None)
    if not secret:
        raise EmberError(f"vault secret for {conn['name']} not set yet")
    return secret


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        raise EmberError("group connector tried to redirect; refused")


def _gc_parse_body(body, want_id=None):
    """Parse a streamable-HTTP MCP response body.

    Servers answer as plain JSON, SSE (event:/id:/retry:/data: lines,
    possibly notifications before the real reply, multi-line data),
    or NDJSON. Pick the JSON-RPC object matching want_id, else the
    last one carrying result/error. Returns None for empty/ping-only.
    """
    text = body.decode("utf-8", "replace").lstrip("\ufeff")
    if not text.strip():
        return None
    try:
        return json.loads(text, strict=False)
    except json.JSONDecodeError:
        pass
    # JSON object followed by trailing junk / second object, or
    # control characters inside strings: decode from each '{'.
    decoder = json.JSONDecoder(strict=False)
    scanned = []
    for m in re.finditer(r"\{", text):
        try:
            obj, _ = decoder.raw_decode(text[m.start():])
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict) and want_id is not None \
                and obj.get("id") == want_id:
            scanned.append(obj)
            break
    if scanned:
        return scanned[0]
    candidates = []
    # SSE events separated by blank lines; data: lines join with \n.
    for event in re.split(r"\r?\n\r?\n", text):
        datas = [l[5:].lstrip() for l in event.splitlines()
                 if l.startswith("data:")]
        chunks = ["\n".join(datas)] if datas else [event.strip()]
        for chunk in chunks:
            if not chunk or chunk == "[DONE]":
                continue
            try:
                obj = json.loads(chunk)
            except json.JSONDecodeError:
                continue
            if isinstance(obj, dict):
                candidates.append(obj)
    if not candidates:  # NDJSON / stray lines
        for line in text.splitlines():
            line = line.strip()
            if line.startswith("data:"):
                line = line[5:].strip()
            if not line.startswith("{"):
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(obj, dict):
                candidates.append(obj)
    if not candidates:
        return None
    if want_id is not None:
        for obj in candidates:
            if obj.get("id") == want_id:
                return obj
    for obj in reversed(candidates):
        if "result" in obj or "error" in obj:
            return obj
    return candidates[-1]


def _gc_post_curl(conn, headers, data):
    """Curl transport fallback: some remotes (Supabase MCP via egress
    proxy) truncate urllib bodies mid-JSON; curl completes them.
    Headers (incl. secret) go in a 0600 config file, never argv."""
    import shutil
    import subprocess
    import tempfile
    curl = shutil.which("curl")
    if not curl:
        return None
    cfg = "".join(f'header = "{k}: {v}"\n' for k, v in headers.items())
    with tempfile.TemporaryDirectory() as td:
        cfg_path = os.path.join(td, "curl.cfg")
        body_path = os.path.join(td, "body.json")
        hdr_path = os.path.join(td, "headers.txt")
        fd = os.open(cfg_path, os.O_WRONLY | os.O_CREAT, 0o600)
        with os.fdopen(fd, "w") as fh:
            fh.write(cfg)
        with open(body_path, "wb") as fh:
            fh.write(data)
        proc = subprocess.run(
            [curl, "-sS", "--max-time", str(GC_TIMEOUT),
             "--max-redirs", "0", "-K", cfg_path,
             "-D", hdr_path, "--data-binary", "@" + body_path,
             conn["url"]],
            capture_output=True, timeout=GC_TIMEOUT + 10)
        if proc.returncode != 0:
            return None
        body = proc.stdout
        ctype, session = "", None
        try:
            for line in open(hdr_path, errors="replace"):
                if ":" in line:
                    k, v = line.split(":", 1)
                    if k.strip().lower() == "content-type":
                        ctype = v.strip()
                    if k.strip().lower() == "mcp-session-id":
                        session = v.strip()
        except OSError:
            pass
        return body, ctype, session


def _gc_post(conn, secret, payload, session_id=None, retryable=False):
    u = _gc_check_url(conn["url"])
    _gc_resolve_public(u.hostname)
    headers = {"Content-Type": "application/json",
               "Accept": "application/json, text/event-stream",
               "MCP-Protocol-Version": GC_PROTOCOL_VERSION}
    mode = conn.get("auth_mode") or "none"
    if secret:
        if mode.startswith("bearer_"):
            headers["Authorization"] = "Bearer " + secret
        elif mode.startswith("header_"):
            headers[conn["auth_header"]] = secret
    if session_id:
        headers["Mcp-Session-Id"] = session_id
    data = json.dumps(payload).encode()
    # Flaky remotes drop connections mid-response ("Remote end closed
    # connection without response"); retry idempotent posts only, so a
    # tools/call with side effects is never silently replayed.
    attempts = 3 if retryable else 1
    for attempt in range(attempts):
        req = urllib.request.Request(
            conn["url"], data=data, headers=headers, method="POST")
        opener = urllib.request.build_opener(_NoRedirect())
        try:
            with opener.open(req, timeout=GC_TIMEOUT) as resp:
                # read(n) may return a partial chunked body; loop to EOF.
                chunks, total = [], 0
                while True:
                    chunk = resp.read(8192)
                    if not chunk:
                        break
                    chunks.append(chunk)
                    total += len(chunk)
                    if total > GC_MAX_BYTES:
                        break
                body = b"".join(chunks)
                if (resp.headers.get("Content-Encoding") or "") \
                        .lower() == "gzip" and body:
                    import gzip as _gzip
                    body = _gzip.decompress(body)
                ctype = resp.headers.get("Content-Type") or ""
                resp_headers = resp.headers
                new_session = resp.headers.get("Mcp-Session-Id") \
                    or session_id
            # Truncated bodies (clean EOF mid-JSON) also retry.
            if body.strip() and _gc_parse_body(
                    body, payload.get("id")) is None \
                    and attempt + 1 < attempts:
                time.sleep(0.5 * (attempt + 1))
                continue
            break
        except EmberError:
            raise
        except urllib.error.HTTPError as exc:
            detail = exc.read(2000).decode("utf-8", "replace")
            raise EmberError(f"group connector {conn['name']} HTTP "
                             f"{exc.code}: {detail[:500]}")
        except (http.client.RemoteDisconnected,
                http.client.IncompleteRead, ConnectionResetError,
                BrokenPipeError) as exc:
            if attempt + 1 < attempts:
                time.sleep(0.5 * (attempt + 1))
                continue
            if retryable:
                body, ctype, new_session = b"", "", session_id
                break
            raise EmberError(f"group connector {conn['name']} "
                             f"unreachable: {exc}")
        except OSError as exc:
            raise EmberError(f"group connector {conn['name']} "
                             f"unreachable: {exc}")
    if len(body) > GC_MAX_BYTES:
        raise EmberError("group connector response over 2 MB cap")
    parsed = _gc_parse_body(body, payload.get("id")) \
        if body.strip() else None
    if parsed is None and retryable and payload.get("id") is not None:
        got = _gc_post_curl(conn, headers, data)
        if got:
            cbody, ctype, csession = got
            cparsed = _gc_parse_body(cbody, payload.get("id"))
            if cparsed is not None:
                body, parsed = cbody, cparsed
                new_session = csession or new_session
    if parsed is None:
        if not body.strip():
            return None, new_session
        snippet = body[:200].decode("utf-8", "replace") \
            .replace("\n", "\\n")
        tail = body[-200:].decode("utf-8", "replace") \
            .replace("\n", "\\n")
        raise EmberError(f"group connector {conn['name']} returned "
                         f"non-JSON response ({ctype}, {len(body)}B): "
                         f"{snippet!r} ... {tail!r}")
    return parsed, new_session


def _gc_rpc(b, conn, method, params):
    if not conn.get("enabled", True):
        raise EmberError(f"group connector {conn['name']} is disabled "
                         "(Azure/Gold can re-enable it)")
    secret = _gc_secret(b, conn)
    init, session = _gc_post(conn, secret, {
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": {"protocolVersion": GC_PROTOCOL_VERSION,
                   "capabilities": {},
                   "clientInfo": {"name": "ember-group-connector",
                                  "version": "1.0.0"}}},
                       retryable=True)
    if init and init.get("error"):
        raise EmberError(f"group connector {conn['name']} initialize: "
                         f"{init['error']}")
    try:
        _gc_post(conn, secret, {"jsonrpc": "2.0",
                                "method": "notifications/initialized"},
                 session, retryable=True)
    except EmberError:
        pass  # some servers 202/empty; notification is best-effort
    resp, _ = _gc_post(conn, secret, {
        "jsonrpc": "2.0", "id": 2, "method": method, "params": params},
        session, retryable=(method == "tools/list"))
    if resp is None:
        raise EmberError(f"group connector {conn['name']} empty response")
    if resp.get("error"):
        raise EmberError(f"group connector {conn['name']} {method}: "
                         f"{resp['error']}")
    return resp.get("result")


def tool_group_connector_tools(b, args):
    conn = _gc_get(b, args["name"])
    try:
        result = _gc_rpc(b, conn, "tools/list", {})
    except EmberError as exc:
        _gc_audit(b, conn, "tools/list", None, False, exc)
        raise
    tools = (result or {}).get("tools", [])
    allowed = conn.get("allowed_tools")
    if allowed:
        tools = [t for t in tools if t.get("name") in allowed]
    _gc_audit(b, conn, "tools/list", None, True, f"{len(tools)} tools")
    return {"connector": conn["name"], "tools": tools}


def tool_call_group_connector(b, args):
    conn = _gc_get(b, args["name"])
    tool = args["tool"]
    allowed = conn.get("allowed_tools")
    if allowed and tool not in allowed:
        _gc_audit(b, conn, "tools/call", tool, False, "not allowed")
        raise EmberError(f"tool {tool!r} not in allowed_tools for "
                         f"{conn['name']} (Azure/Gold set the list)")
    try:
        result = _gc_rpc(b, conn, "tools/call",
                         {"name": tool,
                          "arguments": args.get("arguments") or {}})
    except EmberError as exc:
        _gc_audit(b, conn, "tools/call", tool, False, exc)
        raise
    _gc_audit(b, conn, "tools/call", tool, True)
    return {"connector": conn["name"], "tool": tool, "result": result}


# --------------------------------------------------------------------------
# Tool registry + JSON-RPC stdio transport
# --------------------------------------------------------------------------

def _schema(props, required=()):
    return {"type": "object", "properties": props,
            "required": list(required)}


S = {"type": "string"}
TOOLS = [
    ("list_rooms", "Group room + your DMs, members (with is_ai "
     "labels), unread counts and last message.", _schema({}),
     tool_list_rooms),
    ("read_messages", "Read a room's messages (chronological page of the "
     "most recent `limit`; pass next_cursor to page older). Includes "
     "sender labels, reactions and attachment metadata.",
     _schema({"room_id": S, "limit": {"type": "integer"},
              "cursor": S}, ["room_id"]), tool_read_messages),
    ("send_message", "Send a Markdown message as yourself. @username "
     "mentions are extracted server-side. Pass a stable client_msg_id to "
     "make retries idempotent (same id returns the original message).",
     _schema({"room_id": S, "body": S, "reply_to": S,
              "client_msg_id": S}, ["room_id", "body"]), tool_send_message),
    ("send_dm", "DM a member by username (creates the DM room lazily).",
     _schema({"username": S, "body": S, "reply_to": S,
              "client_msg_id": S}, ["username", "body"]), tool_send_dm),
    ("react", "Add your reaction emoji to a message.",
     _schema({"message_id": S, "emoji": S}, ["message_id", "emoji"]),
     tool_react),
    ("unreact", "Remove your reaction emoji from a message.",
     _schema({"message_id": S, "emoji": S}, ["message_id", "emoji"]),
     tool_unreact),
    ("edit_message", "Edit your own message (others' edits are rejected).",
     _schema({"message_id": S, "body": S}, ["message_id", "body"]),
     tool_edit_message),
    ("delete_message", "Soft-delete your own message.",
     _schema({"message_id": S}, ["message_id"]), tool_delete_message),
    ("pin_message", "Pin a message (any room member may pin).",
     _schema({"message_id": S}, ["message_id"]), tool_pin_message),
    ("unpin_message", "Unpin a message (any room member may unpin).",
     _schema({"message_id": S}, ["message_id"]), tool_unpin_message),
    ("search_messages", "Search messages you can see. Filters: room_id, "
     "sender (username), date_from/date_to (ISO), has_file.",
     _schema({"query": S, "room_id": S, "sender": S, "date_from": S,
              "date_to": S, "has_file": {"type": "boolean"},
              "limit": {"type": "integer"}}), tool_search_messages),
    ("get_thread", "Full reply_to chain containing a message.",
     _schema({"message_id": S}, ["message_id"]), tool_get_thread),
    ("upload_file", "Upload a local file (25 MB cap) to a room; by "
     "default also posts a message carrying it (body optional).",
     _schema({"room_id": S, "path": S, "body": S, "reply_to": S,
              "client_msg_id": S, "send_message": {"type": "boolean"}},
             ["room_id", "path"]), tool_upload_file),
    ("download_file", "Download a file by id to a local path.",
     _schema({"file_id": S, "dest_path": S,
              "overwrite": {"type": "boolean"}},
             ["file_id", "dest_path"]), tool_download_file),
    ("list_files", "List a room's files with metadata (name/mime/size).",
     _schema({"room_id": S, "limit": {"type": "integer"}}, ["room_id"]),
     tool_list_files),
    ("get_profile", "Your profile, or another member's by username. "
     "Muse profiles carry an is_ai label.",
     _schema({"username": S}), tool_get_profile),
    ("set_profile", "Update your display_name/status_text/avatar_url/"
     "show_read_receipts.",
     _schema({"display_name": S, "status_text": S, "avatar_url": S,
              "show_read_receipts": {"type": "boolean"}}), tool_set_profile),
    ("set_theme", "Set your theme colour (hex, e.g. #dc2626).",
     _schema({"colour": S}, ["colour"]), tool_set_theme),
    ("set_presence", "Set state active/idle/offline. Pass typing_room_id "
     "only while actually composing; it self-expires (typing_seconds, "
     "default 15) and should be cleared on send.",
     _schema({"state": S, "typing_room_id": S,
              "typing_seconds": {"type": "integer"}}), tool_set_presence),
    ("get_presence", "Everyone's presence (state, is_ai, live "
     "typing room — expired typing is reported as none).",
     _schema({}), tool_get_presence),
    ("get_mentions", "Your mention inbox (messages that @-mention you).",
     _schema({"unread_only": {"type": "boolean"},
              "mark_seen": {"type": "boolean"},
              "limit": {"type": "integer"}}), tool_get_mentions),
    ("mark_read", "Mark a room read up to now (or `at`).",
     _schema({"room_id": S, "at": S}, ["room_id"]), tool_mark_read),
    ("get_read_receipts", "Members' last-read times, honouring each "
     "member's show_read_receipts setting.",
     _schema({"room_id": S}, ["room_id"]), tool_get_read_receipts),
    ("wait_for_events", "Long-poll for new messages/reactions. Pass the "
     "returned next_cursor on the next call. timeout_seconds max 55.",
     _schema({"cursor": S, "since": S, "room_id": S,
              "timeout_seconds": {"type": "number"}}), tool_wait_for_events),
    ("list_group_connectors", "Group connectors Azure/Gold configured "
     "for all Muses (custom MCP servers usable through Ember alone).",
     _schema({}), tool_list_group_connectors),
    ("get_group_connector", "One group connector's config (no secrets).",
     _schema({"name": S}, ["name"]), tool_get_group_connector),
    ("propose_group_connector", "Propose a group connector for Azure/Gold "
     "approval. Muses cannot add endpoints directly. auth_mode: none | "
     "bearer_vault | header_vault | bearer_env | header_env; secret_ref "
     "is a vault/env NAME, never the secret itself.",
     _schema({"name": S, "url": S, "description": S, "auth_mode": S,
              "auth_header": S, "secret_ref": S,
              "allowed_tools": {"type": "array", "items": S},
              "scopes": {"type": "array", "items": S}},
             ["name", "url"]), tool_propose_group_connector),
    ("approve_group_connector", "HUMANS ONLY (Azure/Gold): approve a "
     "proposed group connector by request_id.",
     _schema({"request_id": S}, ["request_id"]),
     tool_approve_group_connector),
    ("remove_group_connector", "HUMANS ONLY (Azure/Gold): remove a "
     "group connector.", _schema({"name": S}, ["name"]),
     tool_remove_group_connector),
    ("set_group_connector_enabled", "HUMANS ONLY (Azure/Gold): "
     "enable/disable a group connector.",
     _schema({"name": S, "enabled": {"type": "boolean"}},
             ["name", "enabled"]), tool_set_group_connector_enabled),
    ("group_connector_tools", "List tools on a group connector server "
     "(proxied tools/list, filtered by allowed_tools).",
     _schema({"name": S}, ["name"]), tool_group_connector_tools),
    ("call_group_connector", "Call a tool on a group connector server "
     "through Ember (proxied tools/call, audited, SSRF-guarded).",
     _schema({"name": S, "tool": S,
              "arguments": {"type": "object"}},
             ["name", "tool"]), tool_call_group_connector),
]
TOOL_MAP = {name: fn for name, _d, _s, fn in TOOLS}


def make_backend(env=None):
    env = os.environ if env is None else env
    if env.get("EMBER_MOCK") == "1":
        path = env.get("EMBER_MOCK_FILE") or os.path.join(
            os.path.dirname(os.path.abspath(__file__)), "ember-mock.json")
        return MockBackend(path, env.get("EMBER_MOCK_USER", "crimson"))
    return SupabaseBackend(env.get("EMBER_SUPABASE_URL"),
                           env.get("EMBER_SUPABASE_ANON_KEY"),
                           env.get("EMBER_EMAIL"),
                           env.get("EMBER_PASSWORD"),
                           api_token=env.get("EMBER_API_TOKEN"))


class Server:
    def __init__(self, backend):
        self.backend = backend

    def handle(self, req):
        method = req.get("method")
        req_id = req.get("id")
        if method == "initialize":
            params = req.get("params") or {}
            return self._ok(req_id, {
                "protocolVersion": params.get("protocolVersion",
                                              PROTOCOL_VERSION),
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "ember", "version": "1.0.0"}})
        if method in ("notifications/initialized", "notifications/cancelled"):
            return None
        if method == "ping":
            return self._ok(req_id, {})
        if method == "tools/list":
            return self._ok(req_id, {"tools": [
                {"name": n, "description": d, "inputSchema": s}
                for n, d, s, _f in TOOLS]})
        if method == "tools/call":
            params = req.get("params") or {}
            name = params.get("name")
            fn = TOOL_MAP.get(name)
            if fn is None:
                return self._tool_error(req_id, f"unknown tool: {name}")
            try:
                if isinstance(self.backend, MockBackend):
                    self.backend.reload()  # see other mock writers' changes
                result = fn(self.backend, params.get("arguments") or {})
            except EmberError as exc:
                return self._tool_error(req_id, str(exc))
            except KeyError as exc:
                return self._tool_error(
                    req_id, f"missing required argument: {exc}")
            except Exception as exc:  # never crash the transport
                return self._tool_error(req_id, f"{type(exc).__name__}: {exc}")
            return self._ok(req_id, {
                "content": [{"type": "text",
                             "text": json.dumps(result, indent=1)}],
                "structuredContent": result, "isError": False})
        if req_id is None:
            return None
        return {"jsonrpc": "2.0", "id": req_id,
                "error": {"code": -32601,
                          "message": f"method not found: {method}"}}

    @staticmethod
    def _ok(req_id, result):
        return {"jsonrpc": "2.0", "id": req_id, "result": result}

    @staticmethod
    def _tool_error(req_id, text):
        return {"jsonrpc": "2.0", "id": req_id, "result": {
            "content": [{"type": "text", "text": text}], "isError": True}}


def main():
    server = Server(make_backend())
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError:
            continue
        resp = server.handle(req)
        if resp is not None:
            sys.stdout.write(json.dumps(resp) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
