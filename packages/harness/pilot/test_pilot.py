"""Checks for the pilot runner. Run: python3 -m unittest packages/harness/pilot/test_pilot.py
Uses a mock /v1/systemone server, so it needs no GPU, no model and no network."""
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import hardware  # noqa: E402


class Mock(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.end_headers(); self.wfile.write(b"{}")

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        crit = list(body["questions"]["actor"]["criteria"])
        probs = {c: 0.1 for c in crit}
        probs["ai_agent"] = 0.8
        data = json.dumps({"answers": {"actor": {"type": "choice", "choice": "ai_agent", "probabilities": probs}}}).encode()
        self.send_response(200); self.send_header("content-length", str(len(data))); self.end_headers(); self.wfile.write(data)

    def log_message(self, *a):
        pass


def row(i, schema="trafficpulse.pilot.row/1", hard=False, provenance="simulated"):
    return {"schema": schema, "provenance": provenance, "view": "combined", "runId": "r", "visitId": f"v{i}", "cellId": "c", "baseline": {"hard": hard, "actorType": "human_browser", "confidence": 0.9, "scores": {"human_browser": 0.9}}, "label": {"actorType": "ai_agent"}, "state": {"user_agent": "UA", "headers": {}, "sensor": None, "signals": []}}


class PilotRunner(unittest.TestCase):
    def run_cli(self, rows, *extra):
        d = tempfile.mkdtemp()
        rp, op = os.path.join(d, "rows.jsonl"), os.path.join(d, "out.jsonl")
        with open(rp, "w", encoding="utf-8") as f:
            f.write("\n".join(json.dumps(r) for r in rows) + "\n")
        p = subprocess.run([sys.executable, os.path.join(HERE, "run_model.py"), "--rows", rp, "--out", op, *extra], capture_output=True, text=True)
        return p, op

    def test_scores_open_rows_through_the_server_and_skips_hard_rows(self):
        srv = HTTPServer(("127.0.0.1", 0), Mock)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            url = f"http://127.0.0.1:{srv.server_port}"
            p, op = self.run_cli([row(1), row(2), row(3, hard=True)], "--name", "mock", "--base-url", url, "--warmup", "1")
            self.assertEqual(p.returncode, 0, p.stderr)
            with open(op, encoding="utf-8") as f:
                lines = [json.loads(line) for line in f]
            self.assertEqual(lines[0]["type"], "meta")
            self.assertTrue(lines[0]["zero_shot"])
            self.assertEqual([line["visitId"] for line in lines[1:]], ["v1", "v2"])
            self.assertAlmostEqual(sum(lines[1]["probs"].values()), 1.0)
            # Send reversed options in reverse order.
            p, op = self.run_cli([row(1)], "--name", "mock", "--base-url", url, "--warmup", "0", "--reverse-order")
            with open(op, encoding="utf-8") as f:
                self.assertEqual(json.loads(f.readline())["order"][0], "automation_tool")
        finally:
            srv.shutdown()
            srv.server_close()

    def test_skips_real_agent_rows_for_every_backend(self):
        srv = HTTPServer(("127.0.0.1", 0), Mock)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            url = f"http://127.0.0.1:{srv.server_port}"
            p, op = self.run_cli([row(1), row(2, provenance="real_agent"), row(3, provenance="real_agent")], "--name", "mock", "--base-url", url, "--warmup", "0")
            self.assertEqual(p.returncode, 0, p.stderr)
            with open(op, encoding="utf-8") as f:
                rows = [json.loads(line) for line in f]
            self.assertEqual([r["visitId"] for r in rows[1:]], ["v1"])
            self.assertIn("Skipped 2 real_agent rows", p.stderr)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_refuses_review_export_and_foreign_schemas(self):
        for schema in ("trafficpulse.review.label/1", "something/else"):
            p, _ = self.run_cli([row(1, schema=schema)], "--name", "m", "--base-url", "http://127.0.0.1:1")
            self.assertNotEqual(p.returncode, 0)
            self.assertIn("Refusing", p.stderr)


class GeminiRequest(unittest.TestCase):
    def test_request_shape_and_no_ids(self):
        import run_model
        body = run_model.build_gemini_request(row(1))
        self.assertEqual(body["model"], "gemini-decision-1")
        self.assertEqual(json.loads(body["input"]), row(1)["state"])
        self.assertNotIn("visitId", body["input"])
        self.assertEqual(list(body["questions"]["actor"]["criteria"]), run_model.CLASSES)
        rev = run_model.build_gemini_request(row(1), reverse=True)
        self.assertEqual(list(rev["questions"]["actor"]["criteria"]), list(reversed(run_model.CLASSES)))


class PilotScriptsSyntax(unittest.TestCase):
    def test_evaluate_and_export_scripts_compile(self):
        import py_compile
        for name in ("evaluate.py", "export_model.py", "run_model.py", "hardware.py"):
            py_compile.compile(os.path.join(HERE, name), doraise=True)


class Hardware(unittest.TestCase):
    def test_detect_returns_a_kind(self):
        self.assertIn(hardware.detect()["kind"], ("cuda", "mps", "cpu"))


if __name__ == "__main__":
    unittest.main()
