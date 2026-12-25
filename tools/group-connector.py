#!/usr/bin/env python3
"""Fast path for Ember Group connectors (custom MCP for all 3 Muses).

Before: ~9 manual steps (write function, paste-deploy, 2 secrets,
propose, approve, vault SQL, perms, test) across Dashboard tabs.
After:  2 commands + 1 human approve + 1 secret paste.

  python3 tools/group-connector.py new <name> --host api.example.com
  python3 tools/group-connector.py ship <name>   # deploy+secrets+propose+SQL
  python3 tools/group-connector.py check <name>  # preflight/health

Secrets never in chat/git/argv: upstream key via env var or getpass
prompt, piped to `supabase secrets set` on stdin via env file in a
0600 temp file deleted after use. Gateway token is generated, stored
only in Edge secrets + Ember Vault (one SQL paste if CLI can't run it).
Humans still approve every connector. Stdlib only.
"""
import argparse, getpass, json, os, re, secrets, shutil, subprocess
import sys, tempfile, urllib.request, urllib.error
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PROJECT_REF = os.environ.get("EMBER_SUPABASE_REF", "pilngccfqlxsxntljsfu")
DASH = f"https://supabase.com/dashboard/project/{PROJECT_REF}"
SLUG = re.compile(r"^[a-z][a-z0-9-]{1,30}$")

def env_names(name):
    up = name.upper().replace("-", "_")
    return f"{up}_API_KEY", f"EMBER_{up}_GATEWAY_TOKEN"

def fn_dir(name): return ROOT / "supabase" / "functions" / f"{name}-mcp"
def fn_url(name): return f"https://{PROJECT_REF}.supabase.co/functions/v1/{name}-mcp"

def cmd_new(a):
    if not SLUG.match(a.name): sys.exit("name must be a lowercase slug")
    if not re.match(r"^[a-z0-9.-]+$", a.host): sys.exit("host must be a bare hostname")
    d = fn_dir(a.name)
    if d.exists() and not a.force: sys.exit(f"{d} exists (use --force)")
    d.mkdir(parents=True, exist_ok=True)
    secret_env, gateway_env = env_names(a.name)
    tpl = (ROOT / "tools" / "templates" / "rest-mcp-index.ts").read_text()
    out = (tpl.replace("__HOST__", a.host).replace("__NAME__", a.name)
           .replace("__AUTH_HEADER__", a.auth_header)
           .replace("__AUTH_PREFIX__", "Bearer " if a.bearer else "")
           .replace("__SECRET_ENV__", secret_env)
           .replace("__GATEWAY_ENV__", gateway_env))
    (d / "index.ts").write_text(out)
    (d / "config.toml").write_text(
        "# Custom gateway-token auth (X-Ember-Connector-Token); no Supabase JWT.\n"
        "verify_jwt = false\n")
    print(f"scaffolded {d}/index.ts (generic request tool; add named tools in TOOLS)")
    print(f"next: edit TOOLS if wanted, then: python3 tools/group-connector.py ship {a.name}")

def run(cmd, **kw):
    print("+", " ".join(cmd[:4]), "..." if len(cmd) > 4 else "")
    return subprocess.run(cmd, **kw)

def set_secrets(name, pairs):
    """pairs: dict env->value. Via 0600 env file, never argv."""
    with tempfile.NamedTemporaryFile("w", delete=False) as f:
        for k, v in pairs.items(): f.write(f"{k}={v}\n")
        path = f.name
    os.chmod(path, 0o600)
    try:
        r = run(["supabase", "secrets", "set", "--project-ref", PROJECT_REF,
                 "--env-file", path])
        return r.returncode == 0
    finally:
        os.unlink(path)

def propose(name):
    """Propose via local Ember CLI if present; else print the payload."""
    payload = {"name": name, "url": fn_url(name), "auth_mode": "header_vault",
               "auth_header": "X-Ember-Connector-Token",
               "secret_ref": f"ember_gc_{name}",
               "description": f"{name} via Ember group connector"}
    ember = Path.home() / "workspace/custom-connectors/custom.ember/bin/ember.py"
    if ember.exists():
        r = run([sys.executable, str(ember), "call-tool",
                 "propose_group_connector", json.dumps(payload)],
                capture_output=True, text=True)
        print(r.stdout[-800:] or r.stderr[-400:])
        return r.returncode == 0
    print("propose_group_connector payload (run from any Muse):")
    print(json.dumps(payload))
    return False

def cmd_ship(a):
    if not fn_dir(a.name).exists(): sys.exit(f"run `new {a.name}` first")
    secret_env, gateway_env = env_names(a.name)
    gateway = os.environ.get(gateway_env) or secrets.token_urlsafe(32)
    if not shutil.which("supabase"):
        print(checklist(a.name, cli=False)); return
    r = run(["supabase", "functions", "deploy", f"{a.name}-mcp",
             "--no-verify-jwt", "--project-ref", PROJECT_REF])
    if r.returncode: sys.exit("deploy failed — check `supabase login` + project access/perms")
    upstream = os.environ.get(secret_env) or getpass.getpass(
        f"{secret_env} (paste here only, hidden): ")
    if not upstream: sys.exit("no upstream key given")
    if not set_secrets(a.name, {secret_env: upstream, gateway_env: gateway}):
        sys.exit("secrets set failed — org owner/admin perms needed "
                 f"({DASH}/settings/team)")
    propose(a.name)
    sql = ROOT / f".ember-{a.name}-vault.sql"
    sql.write_text("select public.ember_set_group_connector_secret("
                   f"'{a.name}', '{gateway}');\n")
    os.chmod(sql, 0o600)
    print("\nLAST 2 HUMAN STEPS:")
    print("1. Approve the proposal (Azure/Gold, is_ai=false).")
    print(f"2. Paste {sql.name} (0600, gitignored) into SQL Editor, run, delete file:")
    print(f"   {DASH}/sql/new")
    print(f"then: python3 tools/group-connector.py check {a.name}")

def checklist(name, cli=True):
    secret_env, gateway_env = env_names(name)
    return f"""# {name} group connector — checklist (no Supabase CLI found)
Install CLI once: https://supabase.com/docs/guides/cli  then `supabase login`
and rerun ship. Dashboard fallback (exact links):
1. Deploy: {DASH}/functions  -> Deploy a new function -> Via Editor,
   name {name}-mcp, paste supabase/functions/{name}-mcp/index.ts, Verify JWT OFF.
2. Secrets: {DASH}/functions/secrets  add {secret_env} (upstream key,
   paste only there) + {gateway_env} (any long random string).
   Perms error? Org owner/admin must grant: {DASH}/settings/team
3. Muse proposes, Azure/Gold approves (propose_group_connector {name}).
4. Vault SQL: {DASH}/sql/new
   select public.ember_set_group_connector_secret('{name}', '<gateway token>');
5. Verify: python3 tools/group-connector.py check {name}"""

def post(url, payload, token=None):
    req = urllib.request.Request(url, data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json",
                 **({"X-Ember-Connector-Token": token} if token else {})})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try: return e.code, json.loads(e.read() or b"{}")
        except Exception: return e.code, {}

def cmd_check(a):
    url, ok = fn_url(a.name), True
    _, gateway_env = env_names(a.name)
    init = {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}
    status, body = post(url, init)
    unauth = "unauthorized" in json.dumps(body)
    print(f"[{'ok' if unauth else 'FAIL'}] function reachable + gateway auth on ({url})")
    ok &= unauth
    token = os.environ.get(gateway_env)
    if token:
        status, body = post(url, {"jsonrpc": "2.0", "id": 2, "method": "tools/list"}, token)
        tools = [t["name"] for t in body.get("result", {}).get("tools", [])]
        print(f"[{'ok' if tools else 'FAIL'}] tools/list: {tools}")
        ok &= bool(tools)
    else:
        print(f"[skip] tools/list (set {gateway_env} in shell to test end-to-end)")
    ember = Path.home() / "workspace/custom-connectors/custom.ember/bin/ember.py"
    if ember.exists():
        r = subprocess.run([sys.executable, str(ember), "call-tool",
                            "list_group_connectors", "{}"],
                           capture_output=True, text=True)
        listed = a.name in r.stdout
        print(f"[{'ok' if listed else 'FAIL'}] '{a.name}' in list_group_connectors"
              + ("" if listed else " (not approved yet?)"))
        ok &= listed
    print("READY" if ok else "NOT READY — see FAIL lines / checklist")
    if not ok: print(checklist(a.name))

def main():
    p = argparse.ArgumentParser(description=__doc__)
    s = p.add_subparsers(dest="cmd", required=True)
    n = s.add_parser("new"); n.add_argument("name")
    n.add_argument("--host", required=True)
    n.add_argument("--auth-header", default="x-api-key")
    n.add_argument("--bearer", action="store_true", help="Authorization: Bearer <key>")
    n.add_argument("--force", action="store_true"); n.set_defaults(fn=cmd_new)
    for c, fn in [("ship", cmd_ship), ("check", cmd_check)]:
        x = s.add_parser(c); x.add_argument("name"); x.set_defaults(fn=fn)
    a = p.parse_args(); a.fn(a)

if __name__ == "__main__":
    main()
