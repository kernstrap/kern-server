#!/usr/bin/env python3
"""Kern server: receives what the Kern app syncs, keeps it in SQLite, serves the dashboard.

Standard library only, so the container needs nothing installed.

  POST /api/ingest          bearer token   JSON (optionally gzip): sealed records (v 2, see SCHEMA)
  PUT  /api/backup?name=    bearer token   the app's own backup, encrypted on the phone (.noopbak.enc), stored as is
  PUT  /api/backup?share=   share key      LOCAL PATCH 227: a shared strength workout (motion + set ticks), stored in
                                           shares/, never beside the backups. Same path because the proxy lets only
                                           /api/ingest, /api/backup and /healthz past its sign-in.
                                           LOCAL PATCH 235: also a shared sleep answer (JSON, schema kern-sleep-answer/1).
  DELETE /api/backup?share= share key      LOCAL PATCH 235: removes one share; the phone that sent it knows its random id.
  GET  /api/v1/...          proxy or token read API for the dashboard (the proxy's SSO guards it); from any
                                           other address (the home network) only with the bearer token
  GET  /                    dashboard

Environment: KERN_TOKEN (required), KERN_DATA (default /data), KERN_PORT (default 8080),
KERN_KEEP_BACKUPS (default 10), KERN_SHARE_TOKEN (optional: the key friends' builds carry to share strength
workouts; empty turns sharing off), KERN_SHARE_CAP_MB (default 4096: all shares together), KERN_PROXY_NETS (default 127.0.0.0/8,172.16.0.0/12: where the proxy's
connections arrive from, Docker's own networks), KERN_REPORTS (optional: the kern-reports service's folder, for
the Reports tab), KERN_PROXY_SECRET (optional, or the file proxy.secret in KERN_DATA: when set, a request from KERN_PROXY_NETS
counts as the proxy only with the header `X-Kern-Proxy: <secret>`).
"""
import gzip
import zlib
import hmac
import ipaddress
import json
import os
import pathlib
import re
import sqlite3
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

DATA = pathlib.Path(os.environ.get("KERN_DATA", "/data"))
TOKEN = os.environ.get("KERN_TOKEN", "")
PORT = int(os.environ.get("KERN_PORT", "8080"))
KEEP_BACKUPS = int(os.environ.get("KERN_KEEP_BACKUPS", "10"))
STATIC = pathlib.Path(__file__).resolve().parent / "static"
# LOCAL PATCH 157: the proxy (a tunnel agent, in its own container) reaches the published port through Docker,
# so its connections arrive from a Docker gateway; a device on the home network arrives with its own address.
# Before this, anyone on the home network could read every health figure here over plain HTTP.
PROXY_NETS = [ipaddress.ip_network(n.strip()) for n in
              os.environ.get("KERN_PROXY_NETS", "127.0.0.0/8,172.16.0.0/12").split(",") if n.strip()]
# Kern 1.1.4: problem reports arrive at the separate kern-reports service; this server only
# shows them, marks them done and deletes them. Behind the sign-in like every other read.
REPORTS = pathlib.Path(os.environ["KERN_REPORTS"]) if os.environ.get("KERN_REPORTS") else None
REPORT_ID = re.compile(r"^K-[0-9A-F]{4,8}$")
SHARE_TOKEN = os.environ.get("KERN_SHARE_TOKEN", "")
# Kern 1.1.12: the proxy networks above are every Docker network on the host, so another
# container there passed as "the proxy". With KERN_PROXY_SECRET set, a request from those networks also needs the
# header the proxy adds (`X-Kern-Proxy: <secret>`, set in the proxy). Unset keeps the old behaviour.
# Also read from `proxy.secret` in the data folder (root only), so setting it needs no change to the app's config.
def _proxy_secret():
    try:
        return (DATA / "proxy.secret").read_text().strip()
    except OSError:
        return ""
PROXY_SECRET = os.environ.get("KERN_PROXY_SECRET", "") or _proxy_secret()
share_lock = threading.Lock()
SHARE_CAP = int(os.environ.get("KERN_SHARE_CAP_MB", "4096")) * 1024 * 1024
MAX_SHARE = 64 * 1024 * 1024
SHARE_ID = re.compile(r"^[A-Za-z0-9-]{8,64}$")
MAX_INGEST = 32 * 1024 * 1024
MAX_BACKUP = 2 * 1024 * 1024 * 1024
DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")
BACKUP_NAME = re.compile(r"^[A-Za-z0-9._-]{1,120}$")
TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
         ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
         ".json": "application/json", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json"}

# LOCAL PATCH 161: end-to-end encrypted. The phone seals every health figure (KernSyncCrypt.swift) and only the
# dashboard in the browser opens them, so this server keeps what it needs to sort and replace records (dates,
# metric names, opaque record ids) beside the sealed boxes, and nothing it could read a figure from.
SCHEMA = """
CREATE TABLE IF NOT EXISTS metric (id TEXT PRIMARY KEY, key TEXT, source TEXT, title TEXT, category TEXT,
                                   unit TEXT, decimals INTEGER);
CREATE TABLE IF NOT EXISTS box_point (day TEXT PRIMARY KEY, box TEXT NOT NULL, updated INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS box_day (day TEXT PRIMARY KEY, box TEXT NOT NULL, updated INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS box_night (id TEXT PRIMARY KEY, wake_day TEXT NOT NULL, box TEXT NOT NULL,
                                      updated INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS box_night_wake_day ON box_night (wake_day);
CREATE TABLE IF NOT EXISTS box_workout (id TEXT PRIMARY KEY, day TEXT NOT NULL, box TEXT NOT NULL,
                                        updated INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS box_workout_day ON box_workout (day);
CREATE TABLE IF NOT EXISTS box_watch (id TEXT PRIMARY KEY, box TEXT NOT NULL, updated INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ingest (ts INTEGER NOT NULL, device TEXT, bytes INTEGER, metrics INTEGER,
                                   points INTEGER, days INTEGER, nights INTEGER);
"""
# The plaintext tables of the first server (patches 1 to 160). Dropped on start, and the file rewritten so
# their pages do not linger in it.
PLAIN_TABLES = ("point", "day", "night", "watch_night", "workout")
BOX = re.compile(r"^[A-Za-z0-9+/]{40,}={0,2}$")
RID = re.compile(r"^[0-9a-f]{64}$")

lock = threading.Lock()
db = None


def open_db():
    DATA.mkdir(parents=True, exist_ok=True)
    (DATA / "backups").mkdir(exist_ok=True)
    conn = sqlite3.connect(DATA / "kern.sqlite", check_same_thread=False)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=FULL")
    conn.execute("PRAGMA secure_delete=ON")
    found = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    if found & set(PLAIN_TABLES):
        for name in PLAIN_TABLES:
            conn.execute(f"DROP TABLE IF EXISTS {name}")
        conn.execute("DELETE FROM ingest")
        conn.commit()
        conn.execute("VACUUM")
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    conn.executescript(SCHEMA)
    return conn


def boxed(items, *fields):
    """The well-formed records of a list: dicts with a sealed `box` and the named plaintext fields."""
    out = []
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, dict) or not isinstance(item.get("box"), str) or not BOX.match(item["box"]):
            continue
        values = [item.get(f) for f in fields]
        if all(isinstance(v, str) and (DAY.match(v) if f in ("day", "wakeDay") else RID.match(v))
               for f, v in zip(fields, values)):
            out.append(values + [item["box"]])
    return out


def ingest(payload, size):
    """Store one sync. Everything is an upsert or a replacement from a stated day, so a repeated or overlapping
    sync is harmless."""
    if payload.get("v") != 2:
        raise ValueError("plaintext sync refused: this server only keeps sealed records (Kern patch 161)")
    now = int(time.time())
    metrics = points = days = nights = workouts = 0
    with lock, db:
        for meta in payload.get("metrics") or []:
            mid = str(meta.get("id") or "") if isinstance(meta, dict) else ""
            if not mid:
                continue
            db.execute("INSERT INTO metric (id, key, source, title, category, unit, decimals) VALUES (?,?,?,?,?,?,?) "
                       "ON CONFLICT(id) DO UPDATE SET key=excluded.key, source=excluded.source, title=excluded.title, "
                       "category=excluded.category, unit=excluded.unit, decimals=excluded.decimals",
                       (mid, meta.get("key"), meta.get("source"), meta.get("title"), meta.get("category"),
                        meta.get("unit"), int(meta.get("decimals") or 0)))
            metrics += 1
        rows = boxed(payload.get("points"), "day")
        # A full sync replaces every day's values, so a day the app has since dropped does not linger.
        if payload.get("pointsFull") is True and rows:
            db.execute("DELETE FROM box_point")
        db.executemany("INSERT INTO box_point (day, box, updated) VALUES (?,?,?) "
                       "ON CONFLICT(day) DO UPDATE SET box=excluded.box, updated=excluded.updated",
                       [(d, b, now) for d, b in rows])
        points = len(rows)
        rows = boxed(payload.get("days"), "day")
        db.executemany("INSERT INTO box_day (day, box, updated) VALUES (?,?,?) "
                       "ON CONFLICT(day) DO UPDATE SET box=excluded.box, updated=excluded.updated",
                       [(d, b, now) for d, b in rows])
        days = len(rows)
        # Nights: every night waking on or after `nightsFrom` is replaced by the ones sent (a corrected night
        # keeps its id; one whose start moved has a new id, and the old one goes here).
        rows = boxed(payload.get("nights"), "id", "wakeDay")
        since = payload.get("nightsFrom")
        if isinstance(since, str) and DAY.match(since):
            db.execute("DELETE FROM box_night WHERE wake_day >= ?", (since,))
        db.executemany("INSERT INTO box_night (id, wake_day, box, updated) VALUES (?,?,?,?) "
                       "ON CONFLICT(id) DO UPDATE SET wake_day=excluded.wake_day, box=excluded.box, "
                       "updated=excluded.updated", [(i, w, b, now) for i, w, b in rows])
        nights = len(rows)
        # Workouts. The phone sends every one it has from the day `workoutsFrom` on, so what it no longer has goes.
        since = payload.get("workoutsFrom")
        if isinstance(payload.get("workouts"), list) and isinstance(since, str) and DAY.match(since):
            rows = boxed(payload.get("workouts"), "id", "day")
            db.execute("DELETE FROM box_workout WHERE day >= ?", (since,))
            db.executemany("INSERT INTO box_workout (id, day, box, updated) VALUES (?,?,?,?) "
                           "ON CONFLICT(id) DO UPDATE SET day=excluded.day, box=excluded.box, updated=excluded.updated",
                           [(i, d, b, now) for i, d, b in rows])
            workouts = len(rows)
        # Nights another device recorded in Apple Health, for the nightly fit.
        db.executemany("INSERT INTO box_watch (id, box, updated) VALUES (?,?,?) "
                       "ON CONFLICT(id) DO UPDATE SET box=excluded.box, updated=excluded.updated",
                       [(i, b, now) for i, b in boxed(payload.get("watchNights"), "id")])
        db.execute("INSERT INTO ingest (ts, device, bytes, metrics, points, days, nights) VALUES (?,?,?,?,?,?,?)",
                   (now, str(payload.get("device") or "")[:80], size, metrics, points, days, nights))
        db.execute("DELETE FROM ingest WHERE ts < ?", (now - 90 * 86400,))
    return {"ok": True, "metrics": metrics, "points": points, "days": days, "nights": nights,
            "workouts": workouts, "at": now,
            "learned": learned().get("params") or {},
            "reports": reports_summary()}


def learned():
    """What the nightly fit last wrote: the values the phone applies. The fit's report stays on
    the fitting machine (it names night times)."""
    try:
        found = json.loads((DATA / "learned.json").read_text())
        return {"params": found.get("params") or {}, "at": found.get("at")} if isinstance(found, dict) else {}
    except (OSError, ValueError, AttributeError):
        return {}


def engine():
    """LOCAL PATCH 175: the Engine report the fitting job sealed: {v, at, box}, the box
    opened in the browser with the dashboard key, place "engine|v1". None until the first report arrives."""
    try:
        found = json.loads((DATA / "engine.json").read_text())
        return found if isinstance(found, dict) and isinstance(found.get("box"), str) else None
    except (OSError, ValueError):
        return None


def backups():
    out = []
    for path in (DATA / "backups").glob("*"):
        if path.is_file() and not path.name.endswith(".part"):
            stat = path.stat()
            out.append({"name": path.name, "size": stat.st_size, "at": int(stat.st_mtime)})
    return sorted(out, key=lambda b: b["at"], reverse=True)


def status():
    last = db.execute("SELECT ts, device, bytes, metrics, points, days, nights FROM ingest "
                      "ORDER BY ts DESC LIMIT 1").fetchone()
    return {
        "now": int(time.time()),
        "lastIngest": None if not last else dict(zip(("at", "device", "bytes", "metrics", "points", "days",
                                                       "nights"), last)),
        "counts": {name: db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
                   for name, table in (("metric", "metric"), ("point", "box_point"), ("day", "box_day"),
                                       ("night", "box_night"), ("workout", "box_workout"))},
        "backups": backups(),
    }


def reports_list():
    if not REPORTS or not REPORTS.is_dir():
        return {"reports": [], "available": False}
    out = []
    for meta in REPORTS.glob("K-*.json"):
        try:
            item = json.loads(meta.read_text())
        except (OSError, ValueError):
            continue
        item.pop("nonce", None)
        item.pop("deleteHash", None)   # Kern 1.1.6: the sender's delete code, hashed; not for the dashboard
        item["id"] = meta.stem
        item["done"] = (REPORTS / f"{meta.stem}.done").exists()
        item["hasLog"] = (REPORTS / f"{meta.stem}.log.gz").exists()
        item["hasDiag"] = (REPORTS / f"{meta.stem}.diag.json.gz").exists()
        sym = REPORTS / f"{meta.stem}.sym.txt"
        item["sym"] = sym.read_text(errors="replace")[:200_000] if sym.exists() else None
        out.append(item)
    out.sort(key=lambda r: r.get("received", 0), reverse=True)
    return {"reports": out, "available": True}


def reports_summary():
    """Kern 1.1.5: the open reports, told to the phone in every sync reply so it can notify the wearer of a new one."""
    listing = reports_list()
    if not listing["available"]:
        return None
    open_ = [r for r in listing["reports"] if not r["done"]]
    latest = open_[0] if open_ else None
    return {"open": len(open_), "latest": {"id": latest["id"], "received": latest.get("received"),
                                           "note": (latest.get("note") or "")[:120]} if latest else None}


def read(path, query):
    if path == "/api/v1/reports":
        return reports_list()
    with lock:
        if path == "/api/v1/learned":
            count = db.execute("SELECT COUNT(*) FROM box_watch").fetchone()[0]
            return {"learned": learned(), "watchNights": count}
        if path == "/api/v1/status":
            return status()
        if path == "/api/v1/engine":
            return engine() or {"v": 1, "at": None, "box": None}
        if path == "/api/v1/vault":
            # Everything the dashboard shows, sealed; app.js opens it and answers its own queries.
            return {
                "v": 2,
                "status": status(),
                "metrics": [dict(zip(("id", "key", "source", "title", "category", "unit", "decimals"), r))
                            for r in db.execute("SELECT id, key, source, title, category, unit, decimals "
                                                "FROM metric ORDER BY rowid")],
                "points": [list(r) for r in db.execute("SELECT day, box FROM box_point ORDER BY day")],
                "days": [list(r) for r in db.execute("SELECT day, box, updated FROM box_day ORDER BY day")],
                "nights": [list(r) for r in db.execute("SELECT id, wake_day, box FROM box_night ORDER BY wake_day")],
                "workouts": [list(r) for r in db.execute("SELECT id, day, box FROM box_workout ORDER BY day")],
            }
    return None


pieces_lock = threading.Lock()
PIECE = re.compile(r"^\.(.+)\.(\d+)\.(\d+)\.piece$")


def join_pieces(folder, name, total):
    """How many bytes from the start the stored pieces cover; when that is all of them, the backup."""
    found = {}
    for path in folder.glob(".*.piece"):
        match = PIECE.match(path.name)
        if not match:
            continue
        if time.time() - path.stat().st_mtime > 86400:
            path.unlink(missing_ok=True)   # an upload that never finished
        elif match.group(1) == name and int(match.group(2)) == total:
            found[int(match.group(3))] = path
    have = 0
    while have in found:
        have += found[have].stat().st_size
    if have != total:
        return have
    joined = folder / (name + ".part")
    with open(joined, "wb") as out:
        at = 0
        while at < total:
            with open(found[at], "rb") as piece:
                while True:
                    chunk = piece.read(1 << 20)
                    if not chunk:
                        break
                    out.write(chunk)
            at += found[at].stat().st_size
        out.flush()
        os.fsync(out.fileno())
    os.replace(joined, folder / name)
    for path in found.values():
        path.unlink(missing_ok=True)
    return total


SHARE_KEEP_DAYS = int(os.environ.get("KERN_SHARE_KEEP_DAYS", "365"))


def expire_shares(now=None):
    """Kern 1.1.5: shared sleep nights and strength workouts are kept for at most a year, as the privacy page
    (kernstrap.github.io) says; the phone can delete them sooner ("Delete what I sent")."""
    folder = DATA / "shares"
    if not folder.is_dir():
        return
    cutoff = (now or time.time()) - SHARE_KEEP_DAYS * 86400
    for share in folder.glob("*.kshare"):
        try:
            if share.stat().st_mtime < cutoff:
                share.unlink()
        except FileNotFoundError:
            pass


def expire_shares_every(hours=6):
    while True:
        try:
            expire_shares()
        except OSError as error:
            print(f"kern: share expiry failed: {error}", flush=True)
        time.sleep(hours * 3600)


class Handler(BaseHTTPRequestHandler):
    server_version = "Kern/1"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        # Kern 1.1.12: "via proxy" marks a request that passed the proxy check (address, and the secret when set).
        print(f"{self.address_string()} {fmt % args}{' via proxy' if self.from_proxy() else ''}", flush=True)

    def send(self, status, body=b"", content_type="application/json", cache="no-store"):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, separators=(",", ":")).encode()
        packed = len(body) > 4096 and "gzip" in self.headers.get("Accept-Encoding", "")
        if packed:
            body = gzip.compress(body, 6)
        self.send_response(status)
        if packed:
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Vary", "Accept-Encoding")
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        self.send_header("X-Content-Type-Options", "nosniff")
        # A request refused before its body was read leaves that body on the socket, where a proxy that
        # reuses the connection would have it read as the start of the next request. Close instead.
        if self.command in ("POST", "PUT") and not getattr(self, "consumed", False):
            self.close_connection = True
            self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def from_proxy(self):
        try:
            peer = ipaddress.ip_address(self.client_address[0])
        except ValueError:
            return False
        if peer.version == 6 and peer.ipv4_mapped:
            peer = peer.ipv4_mapped
        if not any(peer in net for net in PROXY_NETS):
            return False
        return not PROXY_SECRET or hmac.compare_digest(self.headers.get("X-Kern-Proxy", "").strip(), PROXY_SECRET)

    def authorised(self):
        given = self.headers.get("Authorization", "")
        return bool(TOKEN) and given.startswith("Bearer ") and hmac.compare_digest(given[7:].strip(), TOKEN)

    def share_authorised(self):
        given = self.headers.get("Authorization", "")
        return (bool(SHARE_TOKEN) and given.startswith("Bearer ")
                and hmac.compare_digest(given[7:].strip(), SHARE_TOKEN))

    def put_share(self, share_id):
        # LOCAL PATCH 227: one file per shared workout, replaced whole when the same id is sent again. The share
        # key can only write here: it reads nothing, and the sync token is not accepted for it.
        if not self.share_authorised():
            return self.send(401, {"error": "bad share key"})
        size = self.length(MAX_SHARE)
        if not SHARE_ID.match(share_id) or not size:
            return self.send(400, {"error": "bad id or length"})
        folder = DATA / "shares"
        folder.mkdir(parents=True, exist_ok=True)
        old = folder / f"{share_id}.kshare"
        tmp = folder / f".{share_id}.{threading.get_ident()}.tmp"
        # Kern 1.1.12: the space check counts uploads still arriving (their .tmp files) and is made under a lock, so
        # several uploads started at once cannot all pass it and together go past the cap.
        with share_lock:
            used = sum(f.stat().st_size for f in folder.glob("*.kshare"))
            used += sum(f.stat().st_size for f in folder.glob(".*.tmp"))
            if used - (old.stat().st_size if old.exists() else 0) + size > SHARE_CAP:
                return self.send(507, {"error": "share space full"})
            tmp.touch()
            os.truncate(tmp, size)   # reserves the space in the count until the upload ends
        left = size
        try:
            with open(tmp, "r+b") as out:
                while left > 0:
                    chunk = self.rfile.read(min(1 << 20, left))
                    if not chunk:
                        break
                    out.write(chunk)
                    left -= len(chunk)
            self.consumed = left == 0
            if left != 0:
                tmp.unlink(missing_ok=True)
                return self.send(400, {"error": "upload cut short"})
            with share_lock:   # so a space check never sees this file in neither of its two scans
                os.replace(tmp, old)
        except OSError as error:
            tmp.unlink(missing_ok=True)
            return self.send(500, {"error": str(error)})
        self.send(200, {"ok": True, "id": share_id, "size": size})

    def length(self, limit):
        try:
            n = int(self.headers.get("Content-Length", ""))
        except ValueError:
            return None
        return n if 0 <= n <= limit else None

    def do_GET(self):
        url = urlparse(self.path)
        if url.path == "/healthz":
            return self.send(200, {"ok": True})
        if not (self.from_proxy() or self.authorised()):
            return self.send(401, {"error": "only through the proxy"})
        report_log = re.match(r"^/api/v1/reports/(K-[0-9A-F]{4,8})/(log|diag)$", url.path)
        if report_log and REPORTS:
            kind = report_log.group(2)
            path = REPORTS / (f"{report_log.group(1)}.log.gz" if kind == "log" else f"{report_log.group(1)}.diag.json.gz")
            if not path.is_file():
                return self.send(404, {"error": "no log"})
            text = gzip.decompress(path.read_bytes())
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8" if kind == "log" else "application/json")
            self.send_header("Content-Length", str(len(text)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            if "download" in parse_qs(url.query):
                self.send_header("Content-Disposition", f'attachment; filename="{report_log.group(1)}.{"log" if kind == "log" else "ios-diagnostics.json"}"')
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(text)
            return
        if url.path.startswith("/api/v1/"):
            try:
                result = read(url.path, parse_qs(url.query))
            except (ValueError, sqlite3.Error) as error:
                return self.send(400, {"error": str(error)})
            return self.send(200 if result is not None else 404, result if result is not None else {"error": "not found"})
        name = "index.html" if url.path in ("/", "") else url.path.lstrip("/")
        target = (STATIC / name).resolve()
        if STATIC not in target.parents or not target.is_file():
            # The dashboard is one page; an unknown path is a view inside it.
            target = STATIC / "index.html"
            if "." in name.rsplit("/", 1)[-1] or not target.is_file():
                return self.send(404, {"error": "not found"})
        self.send(200, target.read_bytes(), TYPES.get(target.suffix, "application/octet-stream"),
                  cache="no-cache")

    do_HEAD = do_GET

    def report_action(self, method):
        """Mark a report done (POST, again to reopen) or delete it, from the signed-in dashboard only. The custom
        header makes a browser ask first, so another site cannot do it with the owner's sign-in."""
        self.consumed = True
        match = re.match(r"^/api/v1/reports/(K-[0-9A-F]{4,8})(/done)?$", urlparse(self.path).path)
        if not match or not REPORTS:
            return self.send(404, {"error": "not found"})
        if not self.from_proxy() or self.headers.get("X-Kern-Dash") != "1":
            return self.send(401, {"error": "only from the dashboard"})
        report_id = match.group(1)
        if not (REPORTS / f"{report_id}.json").exists():
            return self.send(404, {"error": "no such report"})
        if method == "POST" and match.group(2):
            marker = REPORTS / f"{report_id}.done"
            if marker.exists():
                marker.unlink()
            else:
                marker.write_text(str(int(time.time())))
            return self.send(200, {"id": report_id, "done": marker.exists()})
        if method == "DELETE" and not match.group(2):
            for suffix in (".json", ".log.gz", ".diag.json.gz", ".sym.txt", ".done"):
                (REPORTS / f"{report_id}{suffix}").unlink(missing_ok=True)
            return self.send(200, {"id": report_id, "deleted": True})
        return self.send(404, {"error": "not found"})

    def do_POST(self):
        self.consumed = False
        if urlparse(self.path).path.startswith("/api/v1/reports/"):
            return self.report_action("POST")
        if urlparse(self.path).path != "/api/ingest":
            return self.send(404, {"error": "not found"})
        if not self.authorised():
            return self.send(401, {"error": "bad token"})
        size = self.length(MAX_INGEST)
        if size is None:
            return self.send(413, {"error": "missing or too large Content-Length"})
        raw = self.rfile.read(size)
        self.consumed = len(raw) == size
        try:
            encoding = self.headers.get("Content-Encoding", "").lower()
            if encoding in ("gzip", "deflate"):
                # deflate: what Apple's NSData.compressed(using: .zlib) writes, a raw stream with no header. Both are
                # unpacked to at most MAX_INGEST * 4 (Kern 1.1.12: gzip had no limit, so a small body could fill memory).
                unpacker = zlib.decompressobj(16 + zlib.MAX_WBITS if encoding == "gzip" else -15)
                raw = unpacker.decompress(raw, MAX_INGEST * 4)
                if unpacker.unconsumed_tail:
                    raise ValueError("sync body too large unpacked")
            payload = json.loads(raw)
            if not isinstance(payload, dict):
                raise ValueError("payload must be an object")
            self.send(200, ingest(payload, size))
        except (ValueError, OSError, zlib.error, sqlite3.Error) as error:
            self.send(400, {"error": str(error)})

    def do_DELETE(self):
        # LOCAL PATCH 235: "Delete what I sent" on a friend's phone. Only the share key, only a share; the id is a
        # random one the phone made, so knowing it is what makes it yours. Gone already is fine.
        self.consumed = True
        url = urlparse(self.path)
        if url.path.startswith("/api/v1/reports/"):
            return self.report_action("DELETE")
        share_id = parse_qs(url.query).get("share", [""])[0]
        if url.path != "/api/backup" or not share_id:
            return self.send(404, {"error": "not found"})
        if not self.share_authorised():
            return self.send(401, {"error": "bad share key"})
        if not SHARE_ID.match(share_id):
            return self.send(400, {"error": "bad id"})
        path = DATA / "shares" / f"{share_id}.kshare"
        existed = path.exists()
        path.unlink(missing_ok=True)
        return self.send(200, {"deleted": existed})

    def do_PUT(self):
        self.consumed = False
        url = urlparse(self.path)
        if url.path != "/api/backup":
            return self.send(404, {"error": "not found"})
        query = parse_qs(url.query)
        if "share" in query:
            return self.put_share(query["share"][0])
        if not self.authorised():
            return self.send(401, {"error": "bad token"})
        query = parse_qs(url.query)
        name = query.get("name", [""])[0]
        size = self.length(MAX_BACKUP)
        if not BACKUP_NAME.match(name) or size is None or size == 0:
            return self.send(400, {"error": "bad name or length"})
        # LOCAL PATCH 150/151: a backup may come in pieces (`offset`, `total`), each short enough for the
        # proxy's 60 second limit, sent several at a time (the proxy limits each connection's speed, not the
        # total). Each piece is kept as its own file; the one that completes the set joins them and renames
        # the result. Without `offset` the body is the whole file, as before.
        try:
            offset = int(query["offset"][0]) if "offset" in query else None
            total = int(query["total"][0]) if "total" in query else size
        except ValueError:
            return self.send(400, {"error": "bad offset or total"})
        if offset is not None and (offset < 0 or not 0 < total <= MAX_BACKUP or offset + size > total):
            return self.send(400, {"error": "bad offset or total"})
        folder = DATA / "backups"
        if offset is None:
            part = folder / (name + ".part")
        else:
            part = folder / f".{name}.{total}.{offset}.piece"
        tmp = part.with_name(part.name + f".{threading.get_ident()}.tmp")
        left = size
        try:
            with open(tmp, "wb") as out:
                while left > 0:
                    chunk = self.rfile.read(min(1 << 20, left))
                    if not chunk:
                        break
                    out.write(chunk)
                    left -= len(chunk)
                out.flush()
                os.fsync(out.fileno())
            self.consumed = left == 0
            if left != 0:
                tmp.unlink(missing_ok=True)
                return self.send(400, {"error": "upload cut short"})
            os.replace(tmp, part)
            if offset is not None:
                with pieces_lock:
                    have = join_pieces(folder, name, total)
                if have < total:
                    return self.send(200, {"ok": True, "name": name, "have": have, "done": False})
            else:
                os.replace(part, folder / name)
        except OSError as error:
            tmp.unlink(missing_ok=True)
            return self.send(500, {"error": str(error)})
        for old in backups()[KEEP_BACKUPS:]:
            (folder / old["name"]).unlink(missing_ok=True)
        self.send(200, {"ok": True, "name": name, "size": total, "done": True, "kept": len(backups())})


def main():
    global db
    if not TOKEN:
        raise SystemExit("KERN_TOKEN is not set")
    db = open_db()
    threading.Thread(target=expire_shares_every, daemon=True).start()
    print(f"Kern server on :{PORT}, data in {DATA}", flush=True)
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
