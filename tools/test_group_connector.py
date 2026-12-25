#!/usr/bin/env python3
"""Offline tests: python3 tools/test_group_connector.py"""
import importlib.util, os, shutil, sys, tempfile
from pathlib import Path
spec = importlib.util.spec_from_file_location(
    "gc", Path(__file__).parent / "group-connector.py")
gc = importlib.util.module_from_spec(spec); spec.loader.exec_module(gc)

# scaffold in a temp ROOT, template placeholders all replaced
tmp = Path(tempfile.mkdtemp())
(tmp / "tools" / "templates").mkdir(parents=True)
shutil.copy(Path(__file__).parent / "templates" / "rest-mcp-index.ts",
            tmp / "tools" / "templates" / "rest-mcp-index.ts")
gc.ROOT = tmp
class A: name, host, auth_header, bearer, force = "demo", "api.example.com", "Authorization", True, False
gc.cmd_new(A())
src = (tmp / "supabase/functions/demo-mcp/index.ts").read_text()
assert "__" not in src and "api.example.com" in src and "Bearer " in src
assert "DEMO_API_KEY" in src and "EMBER_DEMO_GATEWAY_TOKEN" in src
assert "verify_jwt = false" in (tmp / "supabase/functions/demo-mcp/config.toml").read_text()
# checklist has exact links + steps, no secrets
c = gc.checklist("demo")
assert "dashboard/project/" in c and "ember_set_group_connector_secret" in c
assert gc.env_names("my-api") == ("MY_API_API_KEY", "EMBER_MY_API_GATEWAY_TOKEN")
assert gc.fn_url("demo").endswith("/functions/v1/demo-mcp")
# ship without CLI prints checklist, does not crash/prompt
gc.shutil.which = lambda _: None
gc.cmd_ship(type("S", (), {"name": "demo"})())
print("ALL PASS")
