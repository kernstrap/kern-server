"""Tests for the Kern server. Run: python3 -m unittest test_server -v (from this folder)."""
import base64
import gzip
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
import zlib

PORT = 18123
TOKEN = "test-token"
BASE = f"http://127.0.0.1:{PORT}"


def call(method, path, body=None, token=TOKEN, headers=None):
    request = urllib.request.Request(BASE + path, data=body, method=method)
    if token:
        request.add_header("Authorization", "Bearer " + token)
    for key, value in (headers or {}).items():
        request.add_header(key, value)
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.read()


def get(path):
    status, body = call("GET", path, token=None)
    return status, json.loads(body)


def ingest(payload, encoding=None):
    raw = json.dumps(payload).encode()
    headers = {"Content-Type": "application/json"}
    if encoding == "gzip":
        raw, headers["Content-Encoding"] = gzip.compress(raw), "gzip"
    elif encoding == "deflate":
        packer = zlib.compressobj(wbits=-15)
        raw, headers["Content-Encoding"] = packer.compress(raw) + packer.flush(), "deflate"
    status, body = call("POST", "/api/ingest", raw, headers=headers)
    return status, json.loads(body)


SECRET = "asleep-0202-secret-figure"


def box(text):
    """A stand-in for a sealed box: base64, long enough to pass the server's shape check."""
    return base64.b64encode(("sealed:" + text).ljust(40, ".").encode()).decode()


def rid(text):
    return hashlib.sha256(text.encode()).hexdigest()


def night(name, wake):
    return {"id": rid(name), "wakeDay": wake, "box": box(name)}


def workout(name, day):
    return {"id": rid(name), "day": day, "box": box(name)}


def v2(**fields):
    return dict({"v": 2, "device": "test", "sentAt": 0}, **fields)


class ServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data = tempfile.TemporaryDirectory()
        # A database as the first server left it, with a plaintext night in it.
        import sqlite3
        old = sqlite3.connect(os.path.join(cls.data.name, "kern.sqlite"))
        old.execute("CREATE TABLE night (start_ts INTEGER PRIMARY KEY, end_ts INTEGER, wake_day TEXT, body TEXT, updated INTEGER)")
        old.execute("INSERT INTO night VALUES (1, 2, '2026-01-01', ?, 0)", (json.dumps({"note": SECRET}),))
        old.execute("CREATE TABLE ingest (ts INTEGER NOT NULL, device TEXT, bytes INTEGER, metrics INTEGER, points INTEGER, days INTEGER, nights INTEGER)")
        old.commit()
        old.close()
        env = dict(os.environ, KERN_TOKEN=TOKEN, KERN_DATA=cls.data.name, KERN_PORT=str(PORT), KERN_KEEP_BACKUPS="2",
                   KERN_SHARE_TOKEN="share-key", KERN_SHARE_CAP_MB="1")
        here = os.path.dirname(os.path.abspath(__file__))
        cls.server = subprocess.Popen([sys.executable, os.path.join(here, "server.py")], env=env,
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(50):
            try:
                if get("/healthz")[0] == 200:
                    return
            except OSError:
                time.sleep(0.1)
        raise RuntimeError("server did not start")

    @classmethod
    def tearDownClass(cls):
        cls.server.terminate()
        cls.server.wait(timeout=5)
        cls.data.cleanup()

    def test_writes_need_the_token(self):
        self.assertEqual(call("POST", "/api/ingest", b"{}", token=None)[0], 401)
        self.assertEqual(call("POST", "/api/ingest", b"{}", token="wrong")[0], 401)
        self.assertEqual(call("PUT", "/api/backup?name=a.noopbak", b"x", token=None)[0], 401)

    def test_a_refused_request_does_not_poison_the_next(self):
        # The body of a refused request used to be read as the start of the next one on a reused connection.
        call("POST", "/api/ingest", b'{"junk": true}', token=None)
        self.assertEqual(ingest(v2(days=[]))[0], 200)

    # LOCAL PATCH 161: the server holds sealed boxes it cannot open; these stand in for them.
    def test_plaintext_syncs_are_refused(self):
        status, reply = ingest({"days": [{"day": "2026-02-02", "active": 100}]})
        self.assertEqual(status, 400)
        self.assertIn("plaintext", reply["error"])

    def test_values_by_day_upsert_and_full_replace(self):
        meta = {"id": "t:steps", "key": "steps", "source": "t", "title": "Steps", "category": "Activity", "unit": "", "decimals": 0}
        ingest(v2(metrics=[meta], points=[{"day": "2026-01-01", "box": box("a")}, {"day": "2026-01-02", "box": box("b")}]))
        ingest(v2(points=[{"day": "2026-01-02", "box": box("c")}]), encoding="gzip")
        vault = get("/api/v1/vault")[1]
        self.assertEqual(dict(vault["points"]), {"2026-01-01": box("a"), "2026-01-02": box("c")})
        self.assertEqual(vault["metrics"][0]["title"], "Steps")
        ingest(v2(pointsFull=True, points=[{"day": "2026-01-03", "box": box("d")}]), encoding="deflate")
        self.assertEqual(get("/api/v1/vault")[1]["points"], [["2026-01-03", box("d")]])

    def test_bad_records_are_dropped_not_stored(self):
        ingest(v2(days=[{"day": "not-a-day", "box": box("x")}, {"day": "2026-01-05", "box": "not base64!"},
                        {"day": "2026-01-06", "box": box("y")}, {"day": "2026-01-07", "active": 5}],
                  nights=[{"id": "short", "wakeDay": "2026-01-06", "box": box("n")}]))
        vault = get("/api/v1/vault")[1]
        self.assertEqual([d[0] for d in vault["days"] if d[0] >= "2026-01-05" and d[0] <= "2026-01-07"], ["2026-01-06"])
        self.assertEqual([n for n in vault["nights"] if n[1] == "2026-01-06"], [])

    def test_nights_from_a_day_on_are_replaced(self):
        ingest(v2(nights=[night("a", "2026-03-01"), night("b", "2026-03-02"), night("c", "2026-03-03")]))
        ingest(v2(nightsFrom="2026-03-02", nights=[night("d", "2026-03-02")]))
        kept = [n[0] for n in get("/api/v1/vault")[1]["nights"] if n[1].startswith("2026-03")]
        self.assertEqual(kept, [rid("a"), rid("d")])
        # A resend of the same night (same id) replaces it.
        ingest(v2(nights=[dict(night("d", "2026-03-02"), box=box("again"))]))
        self.assertEqual([n[2] for n in get("/api/v1/vault")[1]["nights"] if n[0] == rid("d")], [box("again")])

    def test_workouts_a_resend_replaces_its_window(self):
        old, walk = workout("run", "2026-03-20"), workout("walk", "2026-04-01")
        self.assertEqual(ingest(v2(workouts=[old, walk, {"day": "2026-04-01"}], workoutsFrom="0000-01-01"))[1]["workouts"], 2)
        # A recent-window resend without the walk (deleted on the phone) drops it and keeps older ones.
        ingest(v2(workouts=[], workoutsFrom="2026-03-25"))
        self.assertEqual([w[0] for w in get("/api/v1/vault")[1]["workouts"]], [rid("run")])
        # A sync that sends no workouts at all leaves them alone.
        ingest(v2(days=[]))
        self.assertEqual([w[0] for w in get("/api/v1/vault")[1]["workouts"]], [rid("run")])

    def test_watch_nights_are_kept_and_learned_values_come_back_without_the_report(self):
        status, reply = ingest(v2(watchNights=[{"id": rid("w"), "box": box("1")}, {"id": rid("w"), "box": box("2")},
                                              {"box": box("3")}]))
        self.assertEqual((status, reply["learned"]), (200, {}))
        self.assertEqual(get("/api/v1/learned")[1]["watchNights"], 1)
        with open(os.path.join(self.data.name, "learned.json"), "w") as out:
            json.dump({"version": 1, "params": {"stage.remCap": 0.24}, "report": {"nights": ["02:02"]}}, out)
        self.assertEqual(ingest(v2())[1]["learned"], {"stage.remCap": 0.24})
        self.assertNotIn("report", get("/api/v1/learned")[1]["learned"])

    def test_the_engine_report_is_served_sealed_as_the_mac_mini_left_it(self):
        self.assertEqual(get("/api/v1/engine")[1], {"v": 1, "at": None, "box": None})
        with open(os.path.join(self.data.name, "engine.json"), "w") as out:
            json.dump({"v": 1, "at": 1796200000, "box": box("report")}, out)
        self.assertEqual(get("/api/v1/engine")[1]["box"], box("report"))
        with open(os.path.join(self.data.name, "engine.json"), "w") as out:
            out.write("{not json")
        self.assertIsNone(get("/api/v1/engine")[1]["box"])

    def test_the_vault_comes_packed_when_asked(self):
        ingest(v2(days=[{"day": f"2026-05-{d:02d}", "box": box(str(d) * 200)} for d in range(1, 29)]))
        request = urllib.request.Request(BASE + "/api/v1/vault", headers={"Accept-Encoding": "gzip"})
        with urllib.request.urlopen(request, timeout=10) as response:
            self.assertEqual(response.headers.get("Content-Encoding"), "gzip")
            self.assertEqual(json.loads(gzip.decompress(response.read()))["v"], 2)

    def test_the_first_servers_plaintext_is_gone_from_the_file(self):
        with open(os.path.join(self.data.name, "kern.sqlite"), "rb") as stored:
            self.assertNotIn(SECRET.encode(), stored.read())
        tables = get("/api/v1/status")[1]["counts"]
        self.assertIn("night", tables)

    def test_backups_keep_the_newest_and_refuse_odd_names(self):
        for index in range(3):
            status, _ = call("PUT", f"/api/backup?name=b{index}.noopbak", b"data" * (index + 1))
            self.assertEqual(status, 200)
            time.sleep(1.05)
        names = [b["name"] for b in get("/api/v1/status")[1]["backups"]]
        self.assertEqual(names, ["b2.noopbak", "b1.noopbak"])
        self.assertEqual(call("PUT", "/api/backup?name=../x", b"data")[0], 400)
        self.assertEqual(call("PUT", "/api/backup?name=empty.noopbak", b"")[0], 400)

    def test_shared_workouts_need_the_share_key_and_stay_apart_from_backups(self):
        # LOCAL PATCH 227
        share = "/api/backup?share=7d1c1e0a-aaaa-bbbb-cccc-0123456789ab"
        self.assertEqual(call("PUT", share, b"motion")[0], 401, "the sync token is not a share key")
        self.assertEqual(call("PUT", share, b"motion", token=None)[0], 401)
        self.assertEqual(call("PUT", share, b"motion", token="share-key")[0], 200)
        self.assertEqual(call("PUT", share, b"motion2", token="share-key")[0], 200, "a resend replaces it")
        stored = os.path.join(self.data.name, "shares", "7d1c1e0a-aaaa-bbbb-cccc-0123456789ab.kshare")
        with open(stored, "rb") as f:
            self.assertEqual(f.read(), b"motion2")
        self.assertEqual(call("PUT", "/api/backup?share=../x", b"m", token="share-key")[0], 400)
        self.assertEqual(call("PUT", "/api/backup?name=x.noopbak", b"m", token="share-key")[0], 401,
                         "the share key cannot write a backup")
        self.assertEqual(call("PUT", "/api/backup?share=bigbigbig1", b"x" * (1024 * 1024 + 1),
                              token="share-key")[0], 507, "the cap holds")
        names = [b["name"] for b in get("/api/v1/status")[1]["backups"]]
        self.assertFalse(any("kshare" in n for n in names))

    def test_a_share_can_be_deleted_with_the_share_key_only(self):
        # LOCAL PATCH 235: "Delete what I sent"
        share = "/api/backup?share=5e1eef00-aaaa-bbbb-cccc-0123456789ab"
        stored = os.path.join(self.data.name, "shares", "5e1eef00-aaaa-bbbb-cccc-0123456789ab.kshare")
        self.assertEqual(call("PUT", share, b"night", token="share-key")[0], 200)
        self.assertEqual(call("DELETE", share)[0], 401, "the sync token is not a share key")
        self.assertEqual(call("DELETE", share, token=None)[0], 401)
        self.assertTrue(os.path.exists(stored))
        status, body = call("DELETE", share, token="share-key")
        self.assertEqual((status, json.loads(body)["deleted"]), (200, True))
        self.assertFalse(os.path.exists(stored))
        status, body = call("DELETE", share, token="share-key")
        self.assertEqual((status, json.loads(body)["deleted"]), (200, False), "gone already is fine")
        self.assertEqual(call("DELETE", "/api/backup?share=../x", token="share-key")[0], 400)
        self.assertEqual(call("DELETE", "/api/backup?name=b1.noopbak", token="share-key")[0], 404,
                         "a backup cannot be deleted this way")

    def test_a_backup_in_pieces_appears_only_when_complete(self):
        data = bytes(range(256)) * 40   # 10240 bytes
        path = "/api/backup?name=pieces.noopbak&total=10240&offset="
        listed = lambda: [b["name"] for b in get("/api/v1/status")[1]["backups"]]
        # Out of order, one sent twice, as parallel pieces and retries arrive.
        self.assertEqual(call("PUT", path + "8192", data[8192:])[0], 200)
        self.assertEqual(json.loads(call("PUT", path + "0", data[:4096])[1])["have"], 4096)
        self.assertEqual(call("PUT", path + "0", data[:4096])[0], 200)
        self.assertNotIn("pieces.noopbak", listed())
        status, body = call("PUT", path + "4096", data[4096:8192])
        self.assertEqual((status, json.loads(body)["done"]), (200, True))
        with open(os.path.join(self.data.name, "backups", "pieces.noopbak"), "rb") as stored:
            self.assertEqual(stored.read(), data)
        self.assertEqual([n for n in os.listdir(os.path.join(self.data.name, "backups")) if n.endswith((".piece", ".tmp"))], [])
        self.assertEqual(call("PUT", path + "8192", data)[0], 400)   # past the end

    def test_files_outside_the_dashboard_are_not_served(self):
        status, _ = call("GET", "/../server.py", token=None)
        self.assertIn(status, (200, 404))
        if status == 200:
            self.assertIn(b"<!doctype html>", call("GET", "/../server.py", token=None)[1].lower()[:200])

    def test_a_gzip_bomb_is_refused(self):
        # Kern 1.1.12: gzip bodies are unpacked to a limit, as deflate ones always were.
        bomb = gzip.compress(b"[" + b" " * (140 * 1024 * 1024) + b"]")
        status, _ = call("POST", "/api/ingest", bomb, headers={"Content-Encoding": "gzip"})
        self.assertEqual(status, 400)
        self.assertEqual(ingest(v2(days=[{"day": "2026-03-01", "box": box("gz")}]), "gzip")[0], 200)

    def test_shares_sent_at_once_cannot_pass_the_cap_together(self):
        # Kern 1.1.12: the space check and the reservation are made under one lock.
        import threading
        results = []
        def send(n):
            results.append(call("PUT", f"/api/backup?share=parallel-{n:04d}", b"p" * (300 * 1024),
                                token="share-key")[0])
        threads = [threading.Thread(target=send, args=(n,)) for n in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        folder = os.path.join(self.data.name, "shares")
        used = sum(os.path.getsize(os.path.join(folder, f)) for f in os.listdir(folder))
        self.assertLessEqual(used, 1024 * 1024, results)
        self.assertIn(507, results)
        for f in os.listdir(folder):
            if f.startswith("parallel-"):
                os.unlink(os.path.join(folder, f))


class HomeNetworkTests(unittest.TestCase):
    """LOCAL PATCH 157: reads from outside the proxy's networks need the token."""

    def test_the_proxy_secret_is_needed_from_proxy_networks(self):
        # Kern 1.1.12: with KERN_PROXY_SECRET set, a proxy-network address alone is not enough.
        port = PORT + 2
        with tempfile.TemporaryDirectory() as data:
            env = dict(os.environ, KERN_TOKEN=TOKEN, KERN_DATA=data, KERN_PORT=str(port),
                       KERN_PROXY_NETS="127.0.0.0/8", KERN_PROXY_SECRET="proxy-secret")
            here = os.path.dirname(os.path.abspath(__file__))
            server = subprocess.Popen([sys.executable, os.path.join(here, "server.py")], env=env,
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                base = f"http://127.0.0.1:{port}"
                def status(path, headers=None):
                    request = urllib.request.Request(base + path, headers=headers or {})
                    try:
                        with urllib.request.urlopen(request, timeout=10) as response:
                            return response.status
                    except urllib.error.HTTPError as error:
                        return error.code
                for _ in range(50):
                    try:
                        if status("/healthz") == 200:
                            break
                    except OSError:
                        time.sleep(0.1)
                self.assertEqual(status("/api/v1/status"), 401)
                self.assertEqual(status("/api/v1/status", {"X-Kern-Proxy": "wrong"}), 401)
                self.assertEqual(status("/api/v1/status", {"X-Kern-Proxy": "proxy-secret"}), 200)
                self.assertEqual(status("/api/v1/status", {"Authorization": "Bearer " + TOKEN}), 200)
            finally:
                server.terminate()
                server.wait(timeout=5)

    def test_reads_from_the_home_network_need_the_token(self):
        port = PORT + 1
        with tempfile.TemporaryDirectory() as data:
            env = dict(os.environ, KERN_TOKEN=TOKEN, KERN_DATA=data, KERN_PORT=str(port),
                       KERN_PROXY_NETS="10.255.255.0/24")   # loopback is not the proxy here
            here = os.path.dirname(os.path.abspath(__file__))
            server = subprocess.Popen([sys.executable, os.path.join(here, "server.py")], env=env,
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                base = f"http://127.0.0.1:{port}"
                def status(path, token=None):
                    request = urllib.request.Request(base + path)
                    if token:
                        request.add_header("Authorization", "Bearer " + token)
                    try:
                        with urllib.request.urlopen(request, timeout=10) as response:
                            return response.status
                    except urllib.error.HTTPError as error:
                        return error.code
                for _ in range(50):
                    try:
                        if status("/healthz") == 200:
                            break
                    except OSError:
                        time.sleep(0.1)
                self.assertEqual(status("/api/v1/status"), 401)
                self.assertEqual(status("/"), 401)
                self.assertEqual(status("/api/v1/status", token="wrong"), 401)
                self.assertEqual(status("/api/v1/status", token=TOKEN), 200)
            finally:
                server.terminate()
                server.wait(timeout=5)


if __name__ == "__main__":
    unittest.main()
