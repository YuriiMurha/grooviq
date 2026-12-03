#!/usr/bin/env python3
"""Trusted synchronous JS; use DOM clicks and poll subsequent snapshots for async work."""
import argparse
import json
import socket
import uuid
from pathlib import Path


def roll_action(raw):
    action = json.loads(raw)
    if not isinstance(action, dict):
        raise argparse.ArgumentTypeError("expected a QA Roll action object")
    return action


parser = argparse.ArgumentParser(__doc__)
parser.add_argument('--home', required=True)
operation = parser.add_mutually_exclusive_group()
operation.add_argument('--script', type=Path)
operation.add_argument('--step-frame', action='store_true', help='Step one pending frame in hidden QA started with QA_STEP_FRAMES=1')
operation.add_argument('--roll', metavar='JSON', type=roll_action, help='Private QA Roll native action')
operation.add_argument('--quit', action='store_true', help='Request normal Quit, including the unsaved-close guard')
operation.add_argument("--shutdown", action="store_true", help='Force shutdown for cleanup without a dialog')
args = parser.parse_args()
if args.step_frame:
    script = """
if (typeof window.__grooviqQaStepFrame !== "function") {
  throw new Error("Start hidden QA with QA_STEP_FRAMES=1 to step frames");
}
return window.__grooviqQaStepFrame();
"""
elif args.script:
    script = args.script.read_text()
else:
    script = 'return {title:document.title,text:document.body.innerText};'
request = (b'{"shutdown":true}' if args.shutdown else b'{"quit":true}' if args.quit
           else json.dumps({'roll': args.roll}).encode() if args.roll is not None
           else json.dumps({'id': str(uuid.uuid4()), 'script': script}).encode())
if len(request) > 65536:
    parser.error('request exceeds 64 KiB')
with socket.socket(socket.AF_UNIX) as client:
    client.settimeout(10)
    client.connect(str(Path(args.home) / '.qa-driver/control.sock'))
    client.sendall(request)
    client.shutdown(socket.SHUT_WR)
    response = bytearray()
    while chunk := client.recv(4096):
        response.extend(chunk)
        if len(response) > 262144:
            raise SystemExit('response exceeds limit')
reply = json.loads(response)
if reply.get("error"):
    raise SystemExit(reply["error"])
value = reply.get("result")
while isinstance(value, str):
    value = json.loads(value)
print(json.dumps(value if value is not None else reply))
if isinstance(value, dict) and value.get("ok") is False:
    raise SystemExit(1)
