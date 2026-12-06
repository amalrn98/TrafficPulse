#!/usr/bin/env python3
"""Minimal /v1/systemone server for models that ship only a Python API.

Untested against the real weights: the first Hugging Face Job that runs it is the test.
Kinds: pplx (pplx_decider.Decider) and eshbartur (eshbartur.Engine).
"""
import argparse
import json
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path


def load(kind, directory):
    d = Path(directory)
    if kind == "pplx":
        sys.path.insert(0, str(d / "source" / "src"))
        from pplx_decider import Decider  # type: ignore

        dec = Decider.from_pretrained(d, device="cuda")
        return lambda req: dec.decide(req)
    if kind == "eshbartur":
        sys.path.insert(0, str(d))
        from eshbartur import Engine  # type: ignore

        eng = Engine()

        def run(req):
            state = req["state"] if isinstance(req["state"], dict) else {"document": req["state"]}
            response, _ = eng(state, req["questions"])
            return response

        return run
    raise SystemExit(f"unknown kind {kind}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--kind", required=True)
    ap.add_argument("--dir", required=True)
    ap.add_argument("--port", type=int, default=8000)
    a = ap.parse_args()
    decide = load(a.kind, a.dir)

    class H(BaseHTTPRequestHandler):
        def _send(self, code, body):
            data = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            self._send(200, {"status": "ok"}) if self.path == "/health" else self._send(404, {})

        def do_POST(self):
            if self.path != "/v1/systemone":
                return self._send(404, {})
            body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))
            try:
                self._send(200, decide(body))
            except Exception as e:  # report the failure to the client, keep serving
                self._send(500, {"error": str(e)})

        def log_message(self, *args):
            pass

    HTTPServer(("127.0.0.1", a.port), H).serve_forever()


if __name__ == "__main__":
    main()
