"""Serve AimTrace and its read-only replay and evaluation API."""

import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from research import Study

WEB = Path(__file__).with_name("web")
LOCAL_RECORDS = Path(__file__).with_name("data") / "xguardian-v2-test.jsonl"
ASSETS = {"/": ("index.html", "text/html"), "/style.css": ("style.css", "text/css"),
          "/app.js": ("app.js", "text/javascript")}


def handler(study):
    class Handler(BaseHTTPRequestHandler):
        def send_payload(self, status, data, media):
            self.send_response(status)
            self.send_header("Content-Type", media + "; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def send_json(self, data, status=200):
            self.send_payload(status, json.dumps(data, ensure_ascii=False, allow_nan=False).encode(),
                              "application/json")

        def do_GET(self):
            url = urlsplit(self.path)
            if url.path in ASSETS:
                filename, media = ASSETS[url.path]
                self.send_payload(200, (WEB / filename).read_bytes(), media)
            elif url.path == "/api/study":
                self.send_json(study.report)
            elif url.path == "/api/cases":
                self.send_json(study.queue())
            elif url.path.startswith("/api/cases/"):
                case = study.cases.get(url.path.removeprefix("/api/cases/"))
                if case is None or not study.visible(case):
                    self.send_json({"error": "案件不存在"}, 404)
                    return
                query = parse_qs(url.query)
                model = query.get("model", ["geometry"])[0]
                try:
                    index = int(query.get("window", ["0"])[0])
                    if not 0 <= index < len(case["windows"]) or model not in study.models:
                        raise ValueError
                except ValueError:
                    self.send_json({"error": "模型或窗口编号无效"}, 400)
                    return
                self.send_json(study.case_detail(case, model, index))
            else:
                self.send_json({"error": "资源不存在"}, 404)

    return Handler


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--dataset", type=Path, help="normalized player-match JSONL")
    source.add_argument("--demo", action="store_true", help="use synthetic regression fixtures")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--evaluate", action="store_true", help="print evaluation JSON and exit")
    parser.add_argument("--player-disjoint", action="store_true",
                        help="exclude labeled cases of players found in multiple match splits")
    args = parser.parse_args()
    use_local_records = not args.demo and args.dataset is None and LOCAL_RECORDS.is_file()
    try:
        study = Study(LOCAL_RECORDS if use_local_records else args.dataset,
                      player_disjoint=args.player_disjoint or use_local_records)
    except (ValueError, OSError) as error:
        parser.exit(1, f"AimTrace: {error}\n")
    if args.evaluate:
        print(json.dumps(study.report, ensure_ascii=False, indent=2, allow_nan=False))
        return
    with ThreadingHTTPServer(("127.0.0.1", args.port), handler(study)) as server:
        print(f"AimTrace · http://127.0.0.1:{server.server_port}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
