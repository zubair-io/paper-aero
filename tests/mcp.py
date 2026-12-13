import json, sys

for line in sys.stdin:
    request = json.loads(line)
    if "id" not in request:
        continue
    result = (
        {"protocolVersion": "2025-06-18", "capabilities": {}}
        if request["id"] == 1
        else {"content": [{"type": "text", "text": "fixture response"}]}
    )
    print(
        json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}),
        flush=True,
    )
