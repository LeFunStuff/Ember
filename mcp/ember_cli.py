#!/usr/bin/env python3
"""Ember connector CLI for Crimson — direct and warm, no tunnel.

Talks to a persistent local daemon (ember_daemon.py) over a Unix socket;
the daemon holds one ember_mcp.py subprocess (token cached/refreshed
inside) plus a Supabase Realtime websocket for push events. All network
traffic is direct HTTPS/WSS from this VM to Supabase. Public config in
../config.json; password only via EMBER_PASSWORD env from secure entry,
never from a file. --mock uses the offline backend + separate socket.
"""
import json, os, socket, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
ME = os.environ.get("EMBER_USERNAME", "crimson")
CONFIG = os.environ.get("EMBER_CONFIG") or os.path.join(HERE, "..", "config.json")
DAEMON = os.environ.get("EMBER_DAEMON") or os.path.join(HERE, "ember_daemon.py")

def sock_path(mock):
    return os.environ.get("EMBER_SOCK") or (
        f"/tmp/ember-{ME}-mock.sock" if mock else f"/tmp/ember-{ME}.sock")

def daemon_call(mock, req, timeout=70):
    path = sock_path(mock)
    for attempt in range(2):
        try:
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.settimeout(timeout)
            s.connect(path)
            s.sendall((json.dumps(req) + "\n").encode())
            data = b""
            while b"\n" not in data:
                chunk = s.recv(65536)
                if not chunk:
                    break
                data += chunk
            s.close()
            return json.loads(data.split(b"\n")[0])
        except (FileNotFoundError, ConnectionRefusedError):
            if attempt >= 1:
                raise
            # Stale socket file from a dead daemon: remove it, else the
            # wait below sees it instantly and reconnect is refused.
            try:
                os.unlink(path)
            except OSError:
                pass
            env = dict(os.environ)
            if mock:
                env["EMBER_MOCK"] = "1"
            subprocess.Popen([sys.executable, DAEMON], env=env,
                             stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL,
                             start_new_session=True)
            for _ in range(200):  # wait until connectable, not just present
                try:
                    t = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                    t.settimeout(1); t.connect(path); t.close(); break
                except OSError:
                    time.sleep(0.05)

def main(argv):
    mock = "--mock" in argv
    argv = [a for a in argv if a != "--mock"]
    if not argv or argv[0] == "status":
        cfg = json.load(open(CONFIG))
        print(json.dumps({
            "connector": os.environ.get("EMBER_CONNECTOR", "custom.ember"), "email": cfg.get("email"),
            "supabase_url": cfg.get("supabase_url"),
            "password_injected": bool(os.environ.get("EMBER_PASSWORD")),
            "daemon_socket": sock_path(mock),
            "daemon_running": os.path.exists(sock_path(mock)),
        }, indent=2))
        return 0
    t0 = time.time()
    if argv[0] == "list-tools":
        res = daemon_call(mock, {"cmd": "rpc", "method": "tools/list"})
        tools = res.get("result", {}).get("tools", [])
        print(json.dumps([t["name"] for t in tools], indent=2))
        print(f"{len(tools)} tools, {round((time.time()-t0)*1000)} ms",
              file=sys.stderr)
        return 0
    if argv[0] == "call-tool" and len(argv) >= 2:
        args = json.loads(argv[2]) if len(argv) > 2 else {}
        res = daemon_call(mock, {"cmd": "rpc", "method": "tools/call",
                                 "params": {"name": argv[1],
                                            "arguments": args}})
        print(json.dumps(res, indent=2))
        print(f"{round((time.time()-t0)*1000)} ms", file=sys.stderr)
        return 0
    if argv[0] == "events":
        timeout = float(argv[1]) if len(argv) > 1 else 25
        res = daemon_call(mock, {"cmd": "events", "timeout": timeout},
                          timeout=timeout + 10)
        print(json.dumps(res, indent=2))
        return 0
    print("usage: ember.py [--mock] status|list-tools|"
          "call-tool <name> [json-args]|events [timeout-seconds]")
    return 2

if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
