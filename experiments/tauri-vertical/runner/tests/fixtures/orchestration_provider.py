#!/usr/bin/python3 -I
"""Disposable app-server. Execute only the runner's MCP override on the parent."""
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time

home = Path(__file__).parent
os.environ["HOME"] = str(home)
if "--version" in sys.argv:
    print("codex-cli 0.167.1")
    sys.exit()

cwd = Path.cwd()
servers = {}
for arg in sys.argv:
    if arg.startswith("mcp_servers."):
        key, value = arg.split("=", 1)
        obj = servers
        for part in key.split(".")[1:-1]:
            obj = obj.setdefault(part, {})
        obj[key.split(".")[-1]] = json.loads(value)


def launch():
    entry = servers["jauria-sesiones"]
    for name in ("a", "b"):
        while not (home / ("go-" + name)).exists():
            time.sleep(0.01)
        args = dict(provider="codex", cwd=name, title=name, prompt="fixture", idempotencyKey=name)
        call = dict(jsonrpc="2.0", id=1, method="tools/call",
                    params=dict(name="jauria_launch_session", arguments=args))
        out = subprocess.check_output([entry["command"], *entry["args"]],
                                      input=json.dumps(call)+"\n", text=True, timeout=10,
                                      env={"HOME": str(home), **entry["env"]})
        result = json.loads(out)["result"]
        sid = result.get("structuredContent", {}).get("sessionId", "denied")
        tmp = home / "pending"
        tmp.write_text(sid)
        tmp.rename(home / ("receipt-" + name))


for line in sys.stdin:
    msg = json.loads(line)
    if "id" not in msg:
        continue
    method = msg["method"]
    params = msg["params"]
    result = {}
    if method == "config/read":
        if msg["id"] == 3 and (home / "chdir").exists():
            os.chdir(home)
        result = dict(config=dict(mcp_servers=servers))
    elif method == "account/read":
        result = dict(account=dict(type="chatgpt"))
    elif method in ("thread/start", "thread/resume"):
        if servers and params["cwd"] != ".":
            threading.Thread(target=launch, daemon=True).start()
        else:
            (home / "thread-request").touch()
            assert params["cwd"] == "."
            if (home / "swap").exists():
                old = cwd.with_suffix(".old")
                cwd.rename(old)
                cwd.mkdir()
                cwd.rmdir()
                old.rename(cwd)
                (home / "swapped").touch()
        env = dict(environmentId="local", cwd=str(cwd), runtimeWorkspaceRoots=[str(cwd)])
        result = dict(modelProvider="openai", approvalsReviewer="user", approvalPolicy="on-request",
                      sandbox=dict(type="workspaceWrite", networkAccess=False, writableRoots=[]),
                      thread=dict(id="thread-"+cwd.name, environments=[env]))
    elif method == "turn/start":
        assert params["input"][0]["text"] == "fixture"
        (home / ("sent-"+cwd.name)).touch()
        result = dict(turn=dict(id="native-"+cwd.name))
    print(json.dumps(dict(id=msg["id"], result=result)), flush=True)
    if method == "turn/start":
        for event, status in [("started", "inProgress"), ("completed", "completed")]:
            result["turn"]["status"] = status
            print(json.dumps(dict(method="turn/"+event, params=dict(threadId=params["threadId"], **result))), flush=True)
