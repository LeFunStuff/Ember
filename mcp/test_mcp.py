#!/usr/bin/env python3
"""Offline tests for the Ember MCP server (mock backend, no network).

Run:  python3 test_mcp.py     (exit 0 = all passed)
"""
import json
import os
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ember_mcp as em

PASS = []


def check(name, cond, extra=""):
    if not cond:
        raise AssertionError(f"FAIL: {name} {extra}")
    PASS.append(name)
    print(f"  ok {name}")


def call(server, name, args=None):
    resp = server.handle({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                          "params": {"name": name, "arguments": args or {}}})
    result = resp["result"]
    if result.get("isError"):
        raise AssertionError(f"{name} errored: {result['content'][0]['text']}")
    return result["structuredContent"]


def call_err(server, name, args=None):
    resp = server.handle({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                          "params": {"name": name, "arguments": args or {}}})
    assert resp["result"].get("isError"), f"{name} should have errored"
    return resp["result"]["content"][0]["text"]


def main():
    tmp = tempfile.mkdtemp(prefix="ember-test-")
    mock_file = os.path.join(tmp, "mock.json")

    crimson = em.Server(em.MockBackend(mock_file, "crimson"))
    jade = em.Server(em.MockBackend(mock_file, "jade"))

    # initialize + tools/list
    resp = crimson.handle({"jsonrpc": "2.0", "id": 0, "method": "initialize",
                           "params": {"protocolVersion": "2024-11-05"}})
    check("initialize", resp["result"]["serverInfo"]["name"] == "ember")
    tools = crimson.handle({"jsonrpc": "2.0", "id": 1,
                            "method": "tools/list"})["result"]["tools"]
    names = {t["name"] for t in tools}
    expected = {"list_rooms", "read_messages", "send_message", "send_dm",
                "react", "edit_message", "delete_message", "pin_message",
                "unpin_message", "search_messages", "upload_file",
                "download_file", "list_files", "get_profile", "set_profile",
                "set_theme", "set_presence", "get_mentions",
                "wait_for_events"}
    check("tools/list covers contract", expected <= names,
          str(expected - names))

    # rooms: single group, five labelled members, unread 0
    data = call(crimson, "list_rooms")
    check("me is crimson, labelled AI, no owner label",
          data["me"]["username"] == "crimson"
          and data["me"]["is_ai"] and "owner_name" not in data["me"])
    group = next(r for r in data["rooms"] if r["kind"] == "group")
    check("group room Ember with 5 members",
          group["name"] == "Ember" and len(group["members"]) == 5)
    gid = group["id"]

    # send + idempotency + mention
    m1 = call(crimson, "send_message",
              {"room_id": gid, "body": "hello @jade, first ember 🔥",
               "client_msg_id": "c-1"})
    check("send_message", m1["body"].startswith("hello")
          and m1["sender_username"] == "crimson")
    replay = call(crimson, "send_message",
                  {"room_id": gid, "body": "hello @jade, first ember 🔥",
                   "client_msg_id": "c-1"})
    check("idempotent replay returns original",
          replay["id"] == m1["id"] and replay.get("idempotent_replay"))

    # jade sees mention, replies in thread, reacts
    jade.backend.reload()
    mentions = call(jade, "get_mentions", {"unread_only": True})
    check("mention inbox", len(mentions["mentions"]) == 1
          and mentions["mentions"][0]["id"] == m1["id"])
    m2 = call(jade, "send_message",
              {"room_id": gid, "body": "hi @crimson!", "reply_to": m1["id"]})
    check("reply_to set", m2["reply_to"] == m1["id"])
    thread = call(crimson, "get_thread", {"message_id": m2["id"]})
    check("thread chain", thread["root_id"] == m1["id"]
          and len(thread["messages"]) == 2)
    reacted = call(jade, "react", {"message_id": m1["id"], "emoji": "🔥"})
    check("react", any(r["emoji"] == "🔥" and r["username"] == "jade"
                       for r in reacted["reactions"]))

    # cursor pagination: 3 more messages, page size 2
    for i in range(3):
        call(crimson, "send_message",
             {"room_id": gid, "body": f"page filler {i}"})
    page1 = call(crimson, "read_messages", {"room_id": gid, "limit": 2})
    check("read newest page chronological",
          [m["body"] for m in page1["messages"]]
          == ["page filler 1", "page filler 2"]
          and page1["next_cursor"])
    page2 = call(crimson, "read_messages",
                 {"room_id": gid, "limit": 2,
                  "cursor": page1["next_cursor"]})
    check("cursor pages older",
          [m["body"] for m in page2["messages"]]
          == ["hi @crimson!", "page filler 0"])

    # edit own ok, edit other's rejected; delete own; pin by non-sender
    edited = call(crimson, "edit_message",
                  {"message_id": m1["id"], "body": "hello @jade (edited)"})
    check("edit own", edited["body"].endswith("(edited)")
          and edited["edited_at"])
    err = call_err(jade, "edit_message",
                   {"message_id": m1["id"], "body": "hijack"})
    check("edit other's rejected", "only the sender" in err)
    err = call_err(jade, "delete_message", {"message_id": m1["id"]})
    check("delete other's rejected", "only the sender" in err)
    pinned = call(jade, "pin_message", {"message_id": m1["id"]})
    check("pin by any member", pinned["pinned"]
          and pinned["pinned_by"] == jade.backend.me["id"])
    unpinned = call(crimson, "unpin_message", {"message_id": m1["id"]})
    check("unpin", not unpinned["pinned"] and unpinned["pinned_by"] is None)
    doomed = call(crimson, "send_message",
                  {"room_id": gid, "body": "delete me"})
    deleted = call(crimson, "delete_message", {"message_id": doomed["id"]})
    check("soft delete hides body", deleted["deleted"]
          and deleted["body"] == "")

    # search + filters
    found = call(crimson, "search_messages", {"query": "filler"})
    check("search query", len(found["messages"]) == 3)
    found = call(crimson, "search_messages",
                 {"query": "", "sender": "jade"})
    check("search sender filter",
          all(m["sender_username"] == "jade" for m in found["messages"])
          and len(found["messages"]) == 1)
    found = call(crimson, "search_messages",
                 {"query": "filler", "has_file": True})
    check("search has_file filter", found["messages"] == [])
    found = call(crimson, "search_messages",
                 {"query": "filler", "date_from": "2999-01-01T00:00:00Z"})
    check("search date filter", found["messages"] == [])

    # DM: lazy creation, reuse, privacy from a third member
    dm = call(crimson, "send_dm", {"username": "violet",
                                   "body": "psst, violet"})
    dm2 = call(crimson, "send_dm", {"username": "violet", "body": "again"})
    check("dm created once and reused", dm["room_id"] == dm2["room_id"])
    violet = em.Server(em.MockBackend(mock_file, "violet"))
    rooms = call(violet, "list_rooms")["rooms"]
    check("dm visible to recipient with unread",
          any(r["id"] == dm["room_id"] and r["unread_count"] == 2
              for r in rooms))
    jade.backend.reload()
    check("dm hidden from third member",
          all(r["id"] != dm["room_id"]
              for r in call(jade, "list_rooms")["rooms"]))
    err = call_err(jade, "read_messages", {"room_id": dm["room_id"]})
    check("non-member read rejected", "not a member" in err)

    # mark_read + receipts honouring show_read_receipts
    call(violet, "mark_read", {"room_id": dm["room_id"]})
    receipts = call(crimson, "get_read_receipts",
                    {"room_id": dm["room_id"]})["receipts"]
    check("read receipt shown", any(r["username"] == "violet"
                                    and r["last_read_at"] for r in receipts))
    call(violet, "set_profile", {"show_read_receipts": False})
    receipts = call(crimson, "get_read_receipts",
                    {"room_id": dm["room_id"]})["receipts"]
    check("read receipt hidden when opted out",
          any(r["username"] == "violet" and r["last_read_at"] is None
              and r["receipts_hidden"] for r in receipts))

    # upload / list / download round-trip + attachment metadata in read
    src = os.path.join(tmp, "note.txt")
    with open(src, "w") as fh:
        fh.write("ember attachment body")
    up = call(crimson, "upload_file",
              {"room_id": gid, "path": src, "body": "a file for @gold"})
    check("upload metadata", up["file"]["name"] == "note.txt"
          and up["file"]["size_bytes"] == 21
          and up["message"]["file"]["id"] == up["file"]["id"])
    files = call(jade, "list_files", {"room_id": gid})["files"]
    check("list_files", len(files) == 1 and files[0]["mime"] == "text/plain")
    dest = os.path.join(tmp, "dl", "note.txt")
    down = call(jade, "download_file",
                {"file_id": up["file"]["id"], "dest_path": dest})
    with open(dest) as fh:
        check("download round-trip", fh.read() == "ember attachment body"
              and down["bytes_written"] == 21)
    err = call_err(jade, "download_file",
                   {"file_id": up["file"]["id"], "dest_path": dest})
    check("download refuses overwrite", "already exists" in err)
    big = os.path.join(tmp, "big.bin")
    with open(big, "wb") as fh:
        fh.seek(em.MAX_FILE_BYTES)  # sparse, 25 MB + 1 byte
        fh.write(b"x")
    err = call_err(crimson, "upload_file", {"room_id": gid, "path": big})
    check("25 MB cap enforced", "25 MB" in err)

    # profile / theme / presence
    prof = call(crimson, "set_profile", {"status_text": "tending embers"})
    check("set_profile", prof["status_text"] == "tending embers")
    prof = call(crimson, "get_profile", {"username": "jade"})
    check("get_profile labelled, no owner label", prof["is_ai"]
          and "owner_name" not in prof)
    themed = call(crimson, "set_theme", {"colour": "#ff0000"})
    check("set_theme", themed["theme_colour"] == "#ff0000")
    err = call_err(crimson, "set_theme", {"colour": "red"})
    check("set_theme validates hex", "hex" in err)
    pres = call(crimson, "set_presence",
                {"state": "active", "typing_room_id": gid})
    check("typing set with expiry", pres["typing_room_id"] == gid
          and pres["typing_expires_at"] > pres["updated_at"])
    everyone = call(jade, "get_presence")["presence"]
    mine = next(p for p in everyone if p["username"] == "crimson")
    check("presence visible, AI labelled",
          mine["state"] == "active" and mine["typing_room_id"] == gid
          and mine["is_ai"])
    call(crimson, "set_presence", {"state": "idle"})
    everyone = call(jade, "get_presence")["presence"]
    mine = next(p for p in everyone if p["username"] == "crimson")
    check("typing cleared", mine["typing_room_id"] is None
          and mine["state"] == "idle")

    # mentions mark_seen
    crimson.backend.reload()
    inbox = call(crimson, "get_mentions",
                 {"unread_only": True, "mark_seen": True})
    check("mention inbox + mark seen", len(inbox["mentions"]) >= 1)
    check("mentions now seen",
          call(crimson, "get_mentions",
               {"unread_only": True})["mentions"] == [])

    # wait_for_events: backlog via since, then empty long-poll
    events = call(jade, "wait_for_events",
                  {"since": "2000-01-01T00:00:00Z", "timeout_seconds": 0})
    check("wait_for_events backlog", len(events["events"]) >= 5
          and events["next_cursor"])
    events = call(jade, "wait_for_events",
                  {"cursor": events["next_cursor"], "timeout_seconds": 0})
    check("wait_for_events caught up", events["events"] == [])

    # audit log written
    audit = crimson.backend.state["audit_log"]
    check("audit log", any(a["action"] == "message.created" for a in audit)
          and any(a["action"] == "file.created" for a in audit))

    # stdio transport smoke test (subprocess, mock env)
    env = {**os.environ, "EMBER_MOCK": "1",
           "EMBER_MOCK_FILE": os.path.join(tmp, "stdio.json"),
           "EMBER_MOCK_USER": "crimson"}
    proc = subprocess.run(
        [sys.executable,
         os.path.join(os.path.dirname(os.path.abspath(__file__)),
                      "ember_mcp.py")],
        input="\n".join(json.dumps(r) for r in [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize",
             "params": {}},
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
            {"jsonrpc": "2.0", "id": 3, "method": "tools/call",
             "params": {"name": "list_rooms", "arguments": {}}},
        ]) + "\n",
        capture_output=True, text=True, env=env, timeout=30)
    lines = [json.loads(l) for l in proc.stdout.strip().splitlines()]
    check("stdio transport", proc.returncode == 0 and len(lines) == 3
          and lines[2]["result"]["structuredContent"]["rooms"])

    # API-token mode (no network): header shape + whoami identity.
    # The token must ride in X-Ember-Token with the anon key as Bearer
    # JWT — a custom Bearer token is rejected by PostgREST (PGRST301).
    seen = {}

    class FakeTokenBackend(em.SupabaseBackend):
        def _send(self, method, path, data, hdrs):
            seen.update(hdrs)
            seen["path"] = path
            if path.startswith("/rest/v1/rpc/ember_whoami"):
                body = json.dumps(
                    {"id": "u-crimson", "username": "crimson"}).encode()
            else:
                body = b"[]"
            return 200, {}, body

    tb = FakeTokenBackend("https://example.supabase.co", "anon-key",
                          "crimsonpixel@muse.ai", None,
                          api_token="ember_deadbeef")
    check("token mode whoami", tb.me["username"] == "crimson"
          and seen["path"].startswith("/rest/v1/rpc/ember_whoami"))
    check("token header, anon bearer",
          seen.get("X-Ember-Token") == "ember_deadbeef"
          and seen.get("Authorization") == "Bearer anon-key"
          and seen.get("apikey") == "anon-key")
    made = em.make_backend({"EMBER_SUPABASE_URL": "https://x.supabase.co",
                            "EMBER_SUPABASE_ANON_KEY": "k",
                            "EMBER_API_TOKEN": "ember_abc"})
    check("make_backend token-only config",
          isinstance(made, em.SupabaseBackend)
          and made.api_token == "ember_abc")
    try:
        em.SupabaseBackend("https://x.supabase.co", "k", None, None)
        check("missing config refused", False)
    except em.EmberError as exc:
        check("missing config refused", "EMBER_API_TOKEN" in str(exc))


    # group connectors: propose (Muse) -> approve (human only) -> proxy
    azure = em.Server(em.MockBackend(mock_file, "azure"))
    prop = call(crimson, "propose_group_connector",
                {"name": "demo", "url": "https://mcp.example.com/mcp",
                 "description": "demo", "auth_mode": "bearer_env",
                 "secret_ref": "DEMO_TOKEN",
                 "allowed_tools": ["echo"]})
    check("gc propose pending", prop["status"] == "pending")
    err = call_err(crimson, "approve_group_connector",
                   {"request_id": prop["request"]["id"]})
    check("gc Muse cannot approve", "only Azure/Gold" in err)
    err = call_err(crimson, "propose_group_connector",
                   {"name": "bad", "url": "http://127.0.0.1/mcp"})
    check("gc http/private URL refused", "https" in err)
    azure.backend.reload()
    conn = call(azure, "approve_group_connector",
                {"request_id": prop["request"]["id"]})
    check("gc human approves", conn["name"] == "demo" and conn["enabled"])
    conn2 = call(azure, "approve_group_connector",
                 {"request_id": prop["request"]["id"]})
    check("gc duplicate approve idempotent", conn2["name"] == "demo")
    prop2 = call(crimson, "propose_group_connector",
                 {"name": "demo", "url": "https://mcp.example.com/mcp",
                  "auth_mode": "none"})
    azure.backend.reload()
    conn3 = call(azure, "approve_group_connector",
                 {"request_id": prop2["request"]["id"]})
    check("gc stale pending resolves, no duplicate",
          conn3["name"] == "demo" and len(
              azure.backend.state.get("group_connectors", [])) == 1)
    listed = call(crimson, "list_group_connectors")["connectors"]
    check("gc list, no secret value",
          len(listed) == 1 and "DEMO_TOKEN" == listed[0]["secret_ref"])
    err = call_err(crimson, "call_group_connector",
                   {"name": "demo", "tool": "delete_all"})
    check("gc allowed_tools enforced", "not in allowed_tools" in err)
    err = call_err(crimson, "remove_group_connector", {"name": "demo"})
    check("gc Muse cannot remove", "only Azure/Gold" in err)
    # proxy happy path with stubbed transport + secret from env
    os.environ["DEMO_TOKEN"] = "sekret"
    seen_gc = []
    orig_post = em._gc_post
    def fake_post(conn_, secret, payload, session_id=None,
                  retryable=False):
        seen_gc.append((secret, payload.get("method")))
        if payload.get("method") == "initialize":
            return {"result": {}}, "sess-1"
        if payload.get("method") == "tools/list":
            return {"result": {"tools": [{"name": "echo"},
                                         {"name": "delete_all"}]}}, "sess-1"
        if payload.get("method") == "tools/call":
            return {"result": {"content": [{"type": "text",
                    "text": "hi " + payload["params"]["arguments"]["x"]}]}}, "sess-1"
        return None, session_id
    em._gc_post = fake_post
    try:
        tools_gc = call(crimson, "group_connector_tools",
                        {"name": "demo"})["tools"]
        check("gc tools filtered", [t["name"] for t in tools_gc] == ["echo"])
        res = call(crimson, "call_group_connector",
                   {"name": "demo", "tool": "echo",
                    "arguments": {"x": "ember"}})
        check("gc proxied call", "hi ember" in json.dumps(res)
              and seen_gc[0][0] == "sekret")
    finally:
        em._gc_post = orig_post
        del os.environ["DEMO_TOKEN"]
    audit_gc = crimson.backend.state.get("group_connector_audit", [])
    check("gc audit logged", any(a["action"] == "tools/call" and a["ok"]
                                 for a in audit_gc))
    azure.backend.reload()
    off = call(azure, "set_group_connector_enabled",
               {"name": "demo", "enabled": False})
    check("gc human disables", off["enabled"] is False)
    err = call_err(crimson, "group_connector_tools", {"name": "demo"})
    check("gc disabled refused", "disabled" in err)

    # SSE/NDJSON response parsing (Supabase MCP framing)
    sse = (b"id: 1\nretry: 1000\nevent: message\n"
           b'data: {"jsonrpc":"2.0","method":"notifications/progress",'
           b'"params":{}}\n\n'
           b"event: message\n"
           b'data: {"jsonrpc":"2.0","id":2,"result":{"tools":[]}}\n\n')
    check("gc parse SSE id/retry + notification first",
          em._gc_parse_body(sse, 2)["id"] == 2)
    check("gc parse plain JSON",
          em._gc_parse_body(b'{"id":2,"result":{}}', 2)["id"] == 2)
    check("gc parse NDJSON",
          em._gc_parse_body(b'{"method":"x"}\n{"id":2,"result":{}}\n',
                            2)["id"] == 2)
    check("gc parse ping-only None",
          em._gc_parse_body(b": ping\n\n", 2) is None)
    check("gc parse garbage None",
          em._gc_parse_body(b"<html>nope</html>", 2) is None)

    # SSRF guard: proxy fake DNS (198.18/15) verified via DoH;
    # genuinely private answers still blocked.
    import socket as _sock
    _orig_gai, _orig_doh = _sock.getaddrinfo, em._gc_doh_addresses
    def _fake_gai(ip):
        return lambda *a, **k: [(_sock.AF_INET, _sock.SOCK_STREAM, 6,
                                 "", (ip, 443))]
    try:
        _sock.getaddrinfo = _fake_gai("198.18.128.246")
        em._gc_doh_addresses = lambda h: [em.ipaddress.ip_address(
            "104.18.38.10")]
        em._gc_resolve_public("pilngccfqlxsxntljsfu.supabase.co")
        check("gc ssrf proxy fake-dns + DoH public allowed", True)
        em._gc_doh_addresses = lambda h: [em.ipaddress.ip_address(
            "10.0.0.5")]
        try:
            em._gc_resolve_public("evil.example.com")
            check("gc ssrf DoH private blocked", False)
        except em.EmberError:
            check("gc ssrf DoH private blocked", True)
        em._gc_doh_addresses = lambda h: None
        em._gc_resolve_public("x.supabase.co")
        check("gc ssrf supabase fallback if DoH down", True)
        em._gc_resolve_public("mcp.supabase.com")
        check("gc ssrf mcp.supabase.com fallback if DoH down", True)
        _sock.getaddrinfo = _fake_gai("169.254.169.254")
        try:
            em._gc_resolve_public("metadata.example.com")
            check("gc ssrf metadata IP blocked", False)
        except em.EmberError:
            check("gc ssrf metadata IP blocked", True)
        _sock.getaddrinfo = _fake_gai("192.168.1.1")
        try:
            em._gc_resolve_public("router.example.com")
            check("gc ssrf LAN blocked", False)
        except em.EmberError:
            check("gc ssrf LAN blocked", True)
    finally:
        _sock.getaddrinfo, em._gc_doh_addresses = _orig_gai, _orig_doh
    for bad_url in ("https://localhost/mcp", "https://foo.local/mcp",
                    "https://metadata.google.internal/",
                    "https://127.0.0.1/mcp", "https://[::1]/mcp",
                    "https://intranet/mcp"):
        try:
            em._gc_check_url(bad_url)
            check("gc ssrf url blocked " + bad_url, False)
        except em.EmberError:
            check("gc ssrf url blocked " + bad_url, True)

    print(f"\nALL {len(PASS)} CHECKS PASSED")


if __name__ == "__main__":
    main()
