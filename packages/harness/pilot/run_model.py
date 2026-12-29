#!/usr/bin/env python3
"""Scores the pilot rows with a decision model and writes predictions for evaluate.py.

Zero-shot: the model gets the row's state and one `choice` question with the three classes
the open rows can have. No fine-tuning.

Reference model, the Google Gemini Decisions API (the key comes from GEMINI_API_KEY or from a
network secret on the environment):
  python run_model.py --gemini --rows rows.jsonl --out preds.jsonl

Any other model: run a server that speaks POST /v1/systemone (the request and response are
in build_request and probabilities below) and point the runner at it:
  python run_model.py --name my-model --base-url http://127.0.0.1:8000 --rows rows.jsonl --out preds.jsonl

Input is limited to `trafficpulse.pilot.row/1` rows. The review queue export is refused:
labeled review items hold visitor-supplied text and do not leave the instance.
"""
import argparse
import json
import math
import os
import sys
import time
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(__file__))
import hardware  # noqa: E402

PILOT_SCHEMA = "trafficpulse.pilot.row/1"
REVIEW_SCHEMA = "trafficpulse.review.label/1"
CLASSES = ["human_browser", "ai_agent", "automation_tool"]
DESCRIPTIONS = {
    "human_browser": "A person using an ordinary web browser.",
    "ai_agent": "An AI agent acting for a user, often by driving a real browser.",
    "automation_tool": "A script, scraper or headless browser automation.",
}
INSTRUCTIONS = "Who or what sent this web request? Use the user agent, the headers, the browser checks and the listed signals."


def load_rows(path, views):
    rows = []
    skipped_real = 0
    with open(path) as f:
        for line in f:
            if not line.strip():
                continue
            r = json.loads(line)
            if r.get("schema") == REVIEW_SCHEMA:
                raise SystemExit("Refusing review queue export input: it does not leave the instance.")
            if r.get("schema") != PILOT_SCHEMA:
                raise SystemExit(f"Refusing input with schema {r.get('schema')!r}; expected {PILOT_SCHEMA}.")
            if r.get("provenance") == "real_agent":
                # Real-agent rows hold a real person's User-Agent and headers. They are scored
                # locally with evaluate.py and never go to a decision model (DEC-022).
                skipped_real += 1
                continue
            if r["view"] in views and not r["baseline"]["hard"]:
                rows.append(r)
    if skipped_real:
        print(f"Skipped {skipped_real} real_agent rows: they are not sent to a decision model (DEC-022).", file=sys.stderr)
    return rows


def build_request(row, reverse=False):
    order = list(reversed(CLASSES)) if reverse else list(CLASSES)
    return {
        "state": row["state"],
        "questions": {"actor": {"type": "choice", "instructions": INSTRUCTIONS, "criteria": {c: DESCRIPTIONS[c] for c in order}}},
    }


GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/decisions"
GEMINI_MODEL = "gemini-decision-1"
GEMINI_MIN_INTERVAL = 0.4  # free tier: 200 requests/min
GEMINI_TOKENS_PER_MIN = 40000  # free tier: 50,000 tokens/min; stay under it
_token_log = []  # (time, tokens) for the last minute


def throttle_tokens():
    now = time.time()
    while _token_log and now - _token_log[0][0] > 60:
        _token_log.pop(0)
    if sum(t for _, t in _token_log) >= GEMINI_TOKENS_PER_MIN:
        time.sleep(max(1.0, 61 - (now - _token_log[0][0])))


def build_gemini_request(row, reverse=False):
    """Gemini Decisions API: the state is the shared input, the question is a `choice`."""
    q = build_request(row, reverse)["questions"]
    return {"model": GEMINI_MODEL, "input": json.dumps(row["state"], sort_keys=True), "questions": q}


MAX_RESPONSE_BYTES = 1024 * 1024


def _read_limited(resp):
    raw = resp.read(MAX_RESPONSE_BYTES + 1)
    if len(raw) > MAX_RESPONSE_BYTES:
        raise ValueError("response body exceeds limit")
    return raw


def _check_http_url(url):
    if not (url.startswith("https://") or url.startswith("http://")):
        raise ValueError(f"unsupported URL scheme: {url}")


def _retry_after_seconds(headers, fallback):
    value = headers.get("Retry-After") if headers else None
    if not value:
        return fallback
    try:
        secs = float(value.strip())
        if math.isfinite(secs) and secs > 0:
            return min(secs, 120.0)
    except ValueError:
        pass
    return fallback


def post_gemini(body, timeout=60):
    """The key comes from the environment network secret or GEMINI_API_KEY."""
    headers = {"content-type": "application/json"}
    if os.environ.get("GEMINI_API_KEY"):
        headers["x-goog-api-key"] = os.environ["GEMINI_API_KEY"]
    for attempt in range(8):
        throttle_tokens()
        req = urllib.request.Request(GEMINI_URL, data=json.dumps(body).encode(), headers=headers)
        try:
            t0 = time.perf_counter()
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = json.loads(_read_limited(resp))
            data["_ms"] = (time.perf_counter() - t0) * 1000
            _token_log.append((time.time(), int((data.get("usage") or {}).get("total_tokens", 0))))
            return data
        except urllib.error.HTTPError as e:
            code = e.code
            retry_headers = e.headers
            e.close()
            if code in (429, 500, 503) and attempt < 7:
                wait = _retry_after_seconds(retry_headers, 15 * (attempt + 1)) if code == 429 else 2 ** attempt
                time.sleep(wait)
                continue
            raise


def post(url, body, timeout=120):
    _check_http_url(url)
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={"content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(_read_limited(resp))


def probabilities(resp):
    """Return normalised probability per class from a /v1/systemone choice answer."""
    ans = resp["answers"]["actor"]
    probs = ans.get("probabilities") or {}
    out = {}
    for c in CLASSES:
        v = float(probs.get(c, 0.0))
        if not math.isfinite(v) or v < 0:
            raise ValueError(f"invalid probability for {c}: {v}")
        out[c] = v
    total = sum(out.values())
    if total <= 0:
        raise ValueError(f"no probabilities in answer: {ans}")
    return {c: p / total for c, p in out.items()}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--rows", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--gemini", action="store_true", help="use the Gemini Decisions API (harness rows only. The free tier lets Google use the data)")
    ap.add_argument("--name", help="name for a server you run yourself")
    ap.add_argument("--base-url")
    ap.add_argument("--view", action="append", default=None, help="combined and/or middleware (default both)")
    ap.add_argument("--reverse-order", action="store_true", help="list the options in reverse order")
    ap.add_argument("--warmup", type=int, default=5)
    ap.add_argument("--limit", type=int)
    ap.add_argument("--resume", action="store_true", help="keep predictions already in --out and score only the rest")
    a = ap.parse_args()
    views = a.view or ["combined", "middleware"]

    if not (a.gemini or (a.name and a.base_url)):
        raise SystemExit("Give --gemini, or --name with --base-url.")
    hw = hardware.detect()

    rows = load_rows(a.rows, views)
    if a.limit:
        rows = rows[: a.limit]
    base = a.base_url.rstrip("/") if a.base_url else None
    if base:
        _check_http_url(base)
    def ask(r):
        if a.gemini:
            time.sleep(GEMINI_MIN_INTERVAL)
            return post_gemini(build_gemini_request(r, a.reverse_order))
        return post(base + "/v1/systemone", build_request(r, a.reverse_order))

    for r in rows[: a.warmup]:
        ask(r)
    expected_model = GEMINI_MODEL if a.gemini else a.name
    expected_order = list(reversed(CLASSES)) if a.reverse_order else CLASSES
    done = set()
    if a.resume and os.path.exists(a.out):
        with open(a.out) as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    d = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if d.get("type") == "meta":
                    if d.get("model") != expected_model or d.get("order") != expected_order:
                        raise SystemExit("Existing --out meta does not match current flags.")
                elif d.get("type") == "pred":
                    done.add((d["runId"], d["visitId"], d["view"]))
    parent = os.path.dirname(os.path.abspath(a.out))
    if parent:
        os.makedirs(parent, exist_ok=True)
    with open(a.out, "a" if done else "w") as out:
        if not done:
            out.write(json.dumps({"type": "meta", "model": expected_model, "hardware": hw, "order": expected_order, "zero_shot": True, "latency": ("client side over the internet, one request at a time, after warm-up" if a.gemini else "client side, one request at a time, after warm-up. Includes the local HTTP hop, excludes network delay")}) + "\n")
        for i, r in enumerate(rows):
            if (r["runId"], r["visitId"], r["view"]) in done:
                continue
            t0 = time.perf_counter()
            resp = ask(r)
            ms = resp.get("_ms") or (time.perf_counter() - t0) * 1000
            out.write(json.dumps({"type": "pred", "runId": r["runId"], "visitId": r["visitId"], "view": r["view"], "probs": probabilities(resp), "latency_ms": ms}) + "\n")
            out.flush()
            if i % 100 == 0:
                print(f"{i}/{len(rows)}", file=sys.stderr, flush=True)


if __name__ == "__main__":
    main()
