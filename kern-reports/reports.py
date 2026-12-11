#!/usr/bin/env python3
"""kern-reports: receives problem reports from the Kern app, and does nothing else.

A separate service from the Kern sync server on purpose. It has its own port, data folder and tunnel
address, and it can only store reports: it reads no sync data and serves nothing back but a report id. The
dashboard (server.py's Reports tab) reads the same folder.

One endpoint: POST /r with `X-Kern-Report: <report key>`, `Content-Encoding: deflate` (raw, the app's) or `gzip`,
body the packed JSON object:
    {"nonce": "<uuid, the same on every retry>", "note": "...", "contact": "...", "details": {...},
     "night": {...}, "log": "<strap log text>", "logSpan": "24h|3d|7d"}
Answer: {"id": "K-4F2A", "delete": "<code>"}; a retry with a nonce already stored answers with that report's id
and a fresh code (the old one stops working).

Kern 1.1.6: DELETE /r/<id> with `X-Kern-Report: <report key>` and `X-Kern-Delete: <code>` removes that report and
everything stored with it. The code is made for each report when it arrives and only its SHA-256 is kept, so only
the phone that sent the report can delete it: the report key ships inside every copy of the app and is no proof of
who sent what. Answers: 200 {"deleted": id}, 404 when it is already gone, 403 for a wrong code.

Limits (approved 10 Dec): 1 MB per report as sent; REPORTS_PER_HOUR from one address (the proxy's X-Real-Ip);
REPORTS_PER_DAY for everyone; REPORTS_DISK_MB for the folder, past which the oldest finished reports are
removed, and if that is not enough new ones are refused (507), which the app keeps and retries later.

Files in REPORTS_DATA: <id>.json (everything but the log), <id>.log.gz (the log, gzipped), <id>.diag.json.gz (the
iOS freeze and crash reports, whole), <id>.sym.txt (those, symbolicated on the build machine), <id>.done
(written by the dashboard when the report is marked done).

Environment: REPORTS_KEY (required), REPORTS_DATA (/data), REPORTS_PORT (8080), REPORTS_PER_HOUR (4),
REPORTS_PER_DAY (300), REPORTS_DAY_MB (100, what a day's reports may store together), REPORTS_DISK_MB (2048).
"""
import gzip
import hashlib
import hmac
import ipaddress
import json
import os
import re
import secrets
import threading
import time
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

KEY = os.environ.get("REPORTS_KEY", "")
DATA = Path(os.environ.get("REPORTS_DATA", "/data"))
PORT = int(os.environ.get("REPORTS_PORT", "8080"))
PER_HOUR = int(os.environ.get("REPORTS_PER_HOUR", "4"))
PER_DAY = int(os.environ.get("REPORTS_PER_DAY", "300"))
DISK = int(os.environ.get("REPORTS_DISK_MB", "2048")) << 20
# Kern 1.1.12: besides the count, a cap on what a day's reports may store, so a flood of large
# reports cannot fill the folder in days and shut genuine ones out.
DAY_BYTES = int(os.environ.get("REPORTS_DAY_MB", "100")) << 20
MAX_BODY = 1 << 20            # as sent (gzipped)
MAX_JSON = 16 << 20           # unpacked; a gzip bomb stops here
MAX_NOTE = 4000
MAX_CONTACT = 200
NONCE = re.compile(r"^[A-Za-z0-9-]{8,64}$")
REPORT_ID = re.compile(r"^K-[0-9A-F]{4,8}$")

lock = threading.Lock()
hits = {}          # address -> [times]
day = []           # (time, stored bytes) of every accepted report in the last 24 h


def report_files():
    return sorted(DATA.glob("K-*.json"), key=lambda p: p.stat().st_mtime)


def folder_size():
    return sum(p.stat().st_size for p in DATA.iterdir() if p.is_file())


def remove(report_id):
    for suffix in (".json", ".log.gz", ".diag.json.gz", ".sym.txt", ".done"):
        (DATA / f"{report_id}{suffix}").unlink(missing_ok=True)


KEEP_DONE_DAYS = int(os.environ.get("REPORTS_KEEP_DONE_DAYS", "90"))


def expire(now=None):
    """Kern 1.1.5: a report marked done (its .done file, written when it was marked) goes 90 days later, as the
    privacy page (kernstrap.github.io) says. Open reports stay until they are dealt with."""
    cutoff = (now or time.time()) - KEEP_DONE_DAYS * 86400
    for done in DATA.glob("*.done"):
        try:
            if done.stat().st_mtime < cutoff:
                remove(done.stem)
        except FileNotFoundError:
            pass


def make_room(needed):
    """Oldest finished reports go first. Open ones are never removed to make room."""
    if folder_size() + needed <= DISK:
        return True
    for meta in report_files():
        report_id = meta.stem
        if (DATA / f"{report_id}.done").exists():
            remove(report_id)
            if folder_size() + needed <= DISK:
                return True
    return False


def known_nonce(nonce):
    for meta in report_files():
        try:
            if json.loads(meta.read_text()).get("nonce") == nonce:
                return meta.stem
        except (OSError, ValueError):
            continue
    return None


def new_id():
    for width in (4, 4, 4, 6, 8):
        report_id = "K-" + secrets.token_hex(width // 2).upper()
        if not (DATA / f"{report_id}.json").exists():
            return report_id
    raise OSError("no free id")


def delete_code():
    """Kern 1.1.6: a new delete code and the hash kept of it."""
    code = secrets.token_urlsafe(24)
    return code, hashlib.sha256(code.encode()).hexdigest()


def text(value, limit):
    return value[:limit] if isinstance(value, str) else ""


def small(value, limit=20000):
    """A details object kept only if it is a plain JSON object of modest size."""
    if not isinstance(value, dict):
        return None
    packed = json.dumps(value, ensure_ascii=False)
    return value if len(packed) <= limit else None


class Handler(BaseHTTPRequestHandler):
    server_version = "kern-reports"
    sys_version = ""

    def log_message(self, fmt, *args):
        # The address and path only: never the body.
        print(f"{self.address()} {self.command} {self.path} {args[1] if len(args) > 1 else ''}", flush=True)

    def address(self):
        # The proxy in front sets X-Real-Ip to the caller; anything the caller put in X-Forwarded-For first is
        # ignored. Without the proxy (a local test) the socket address counts. Kern 1.1.12: the headers count only
        # when the connection itself comes from a private address (the proxy); from anywhere else they could be
        # made up to dodge the hourly limit, so the socket address counts.
        try:
            peer = ipaddress.ip_address(self.client_address[0])
            if peer.version == 6 and peer.ipv4_mapped:
                peer = peer.ipv4_mapped
            if not (peer.is_private or peer.is_loopback):
                return self.client_address[0]
        except ValueError:
            return self.client_address[0]
        real = self.headers.get("X-Real-Ip", "").strip()
        if real:
            return real
        forwarded = [p.strip() for p in self.headers.get("X-Forwarded-For", "").split(",") if p.strip()]
        return forwarded[-1] if forwarded else self.client_address[0]

    def send(self, status, payload):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if self.command == "POST" and not getattr(self, "consumed", False):
            self.close_connection = True
            self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def do_GET(self):
        if self.path == "/healthz":
            return self.send(200, {"ok": True})
        self.send(404, {"error": "not found"})

    do_HEAD = do_GET

    def do_DELETE(self):
        """Kern 1.1.6: the phone that sent a report removes it (see the module notes)."""
        self.consumed = True
        match = re.fullmatch(r"/r/(K-[0-9A-F]{4,8})", self.path)
        if not match:
            return self.send(404, {"error": "not found"})
        if not (KEY and hmac.compare_digest(self.headers.get("X-Kern-Report", "").strip(), KEY)):
            return self.send(401, {"error": "bad key"})
        report_id = match.group(1)
        given = self.headers.get("X-Kern-Delete", "").strip()
        with lock:
            meta_path = DATA / f"{report_id}.json"
            try:
                meta = json.loads(meta_path.read_text())
            except FileNotFoundError:
                return self.send(404, {"error": "no such report"})
            except (OSError, ValueError):
                return self.send(500, {"error": "unreadable report"})
            kept = meta.get("deleteHash") or ""
            if not (given and kept and hmac.compare_digest(hashlib.sha256(given.encode()).hexdigest(), kept)):
                return self.send(403, {"error": "this report can't be deleted with that code"})
            remove(report_id)
        print(f"report {report_id}: deleted by its sender", flush=True)
        self.send(200, {"deleted": report_id})

    def do_POST(self):
        self.consumed = False
        if self.path != "/r":
            return self.send(404, {"error": "not found"})
        given = self.headers.get("X-Kern-Report", "")
        if not (KEY and hmac.compare_digest(given.strip(), KEY)):
            return self.send(401, {"error": "bad key"})
        try:
            size = int(self.headers.get("Content-Length", ""))
        except ValueError:
            return self.send(411, {"error": "length required"})
        if not 0 < size <= MAX_BODY:
            return self.send(413, {"error": "a report is at most 1 MB"})

        now = time.time()
        address = self.address()
        with lock:
            # Kern 1.1.12: addresses with nothing in the last hour are dropped, so the table cannot grow forever.
            for known in [a for a, times in hits.items() if not any(now - t < 3600 for t in times)]:
                del hits[known]
            recent = [t for t in hits.get(address, []) if now - t < 3600]
            if recent:
                hits[address] = recent
            day[:] = [(t, n) for t, n in day if now - t < 86400]
            if len(recent) >= PER_HOUR:
                return self.send(429, {"error": "too many reports from here; try again later", "retry": 3600})
            if len(day) >= PER_DAY or sum(n for _, n in day) >= DAY_BYTES:
                return self.send(429, {"error": "too many reports today; try again later", "retry": 3600})

        raw = self.rfile.read(size)
        self.consumed = len(raw) == size
        if not self.consumed:
            return self.send(400, {"error": "cut short"})
        try:
            encoding = self.headers.get("Content-Encoding", "").lower()
            if encoding in ("gzip", "deflate"):
                # gzip, or the raw deflate stream Apple's NSData.compressed(using: .zlib) writes (the app's).
                unpacker = zlib.decompressobj(16 + zlib.MAX_WBITS if encoding == "gzip" else -15)
                raw = unpacker.decompress(raw, MAX_JSON)
                if unpacker.unconsumed_tail:
                    raise ValueError("too large unpacked")
            payload = json.loads(raw)
            if not isinstance(payload, dict):
                raise ValueError("not an object")
        except (ValueError, zlib.error) as error:
            return self.send(400, {"error": f"unreadable: {error}"})

        nonce = payload.get("nonce", "")
        note = text(payload.get("note"), MAX_NOTE).strip()
        if not NONCE.match(nonce if isinstance(nonce, str) else "") or not note:
            return self.send(400, {"error": "a report needs a note and a nonce"})
        log = text(payload.get("log"), MAX_JSON)
        packed_log = gzip.compress(log.encode(), 6) if log else b""
        # Kern 1.1.5: the freezes and crashes iOS recorded, whole (their call stacks), in a file of their own.
        diagnostics = [d for d in payload.get("diagnostics") or [] if isinstance(d, dict)][:40] \
            if isinstance(payload.get("diagnostics"), list) else []
        packed_diag = gzip.compress(json.dumps(diagnostics).encode(), 6) if diagnostics else b""

        with lock:
            DATA.mkdir(parents=True, exist_ok=True)
            existing = known_nonce(nonce)
            if existing:
                # Kern 1.1.6: the first answer may have been lost, so the retry gets a fresh delete code. Only the
                # sending phone knows the nonce.
                code, kept = delete_code()
                meta_path = DATA / f"{existing}.json"
                try:
                    old = json.loads(meta_path.read_text())
                    old["deleteHash"] = kept
                    tmp = DATA / f".{existing}.json.tmp"
                    tmp.write_bytes(json.dumps(old, ensure_ascii=False, indent=1).encode())
                    os.replace(tmp, meta_path)
                except (OSError, ValueError):
                    return self.send(200, {"id": existing, "again": True})
                return self.send(200, {"id": existing, "again": True, "delete": code})
            meta = {
                "nonce": nonce,
                "received": int(now),
                "note": note,
                "contact": text(payload.get("contact"), MAX_CONTACT).strip() or None,
                "details": small(payload.get("details")),
                "night": small(payload.get("night"), 60000),
                "logSpan": text(payload.get("logSpan"), 8) or None,
                "logLines": log.count("\n") + (1 if log and not log.endswith("\n") else 0),
                "logBytes": len(log.encode()),
                # Kern 1.1.12: only numbers and short strings, which is all the dashboard expects; a
                # number in `kinds` used to stop the whole Reports tab from drawing.
                "diagnostics": [{"at": d.get("at") if isinstance(d.get("at"), (int, float)) and not isinstance(d.get("at"), bool) else None,
                                 "kinds": [text(k, 40) for k in d.get("kinds") if isinstance(k, str)][:20]
                                 if isinstance(d.get("kinds"), list) else [],
                                 "appVersion": text(d.get("appVersion"), 40)} for d in diagnostics],
            }
            body = json.dumps(meta, ensure_ascii=False, indent=1).encode()
            if not make_room(len(body) + len(packed_log) + len(packed_diag)):
                return self.send(507, {"error": "the report box is full; try again later", "retry": 86400})
            report_id = new_id()
            meta["id"] = report_id
            code, meta["deleteHash"] = delete_code()   # Kern 1.1.6
            body = json.dumps(meta, ensure_ascii=False, indent=1).encode()
            if packed_log:
                tmp = DATA / f".{report_id}.log.tmp"
                tmp.write_bytes(packed_log)
                os.replace(tmp, DATA / f"{report_id}.log.gz")
            if packed_diag:
                tmp = DATA / f".{report_id}.diag.tmp"
                tmp.write_bytes(packed_diag)
                os.replace(tmp, DATA / f"{report_id}.diag.json.gz")
            tmp = DATA / f".{report_id}.json.tmp"
            tmp.write_bytes(body)
            os.replace(tmp, DATA / f"{report_id}.json")
            hits.setdefault(address, []).append(now)
            day.append((now, len(body) + len(packed_log) + len(packed_diag)))
        print(f"report {report_id}: {meta['logLines']} log lines, {len(note)} chars", flush=True)
        self.send(200, {"id": report_id, "delete": code})


def expire_every(hours=6):
    while True:
        try:
            expire()
        except OSError as error:
            print(f"kern-reports: expiry failed: {error}", flush=True)
        time.sleep(hours * 3600)


def main():
    if not KEY:
        raise SystemExit("REPORTS_KEY is not set")
    DATA.mkdir(parents=True, exist_ok=True)
    threading.Thread(target=expire_every, daemon=True).start()
    print(f"kern-reports on :{PORT}, data in {DATA}", flush=True)
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
