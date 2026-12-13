# The socket lives entirely inside the guest. The daemon owns the other end
# of this exec stream, with a separate relay for each VM.
import socket, json, sys

s = socket.socket(socket.AF_UNIX)
s.bind("/run/host-bridge.sock")
s.listen(8)
print("ready", flush=True)
while True:
    with s.accept()[0] as c:
        try:
            c.settimeout(5)
            data = c.makefile("rb").read(65537)
            if len(data) > 65536 or not data.endswith(b"\0"):
                continue
            fields = data[:-1].decode().split("\0")
            print(json.dumps(fields), flush=True)
            reply = json.loads(input())
            c.sendall(reply[0].encode() + bytes([reply[1]]))
        except (OSError, ValueError):
            continue
