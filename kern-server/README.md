# Kern server: the dashboard and the backup

A copy of everything the app shows, on your own machine, with the app's look in a browser.

## What it is

- `server.py`: one Python file, standard library only. Stores what the app sends in SQLite, keeps the
  uploaded backups, serves the read API and the dashboard.
- `static/`: the dashboard (`index.html`, `app.css`, `app.js`, no build step, no dependencies). Today with
  the five topics, Energy, Sleep with earlier nights, Trends, Browse with every metric, sync state and
  the backups. Light and dark. It is read only: corrections, the alarm and settings stay on the phone.
- The app side is `StrandiOS/Statement/KernSync.swift` in the kern-app repository.

## Engine tab

A sixth tab, **Engine**: every algorithm Kern runs (22), each with what it does, its steps in order, the
values in force (learned ones live from `/api/v1/learned`), the tests, its history and its code files.

- `static/engine-catalog.json` (served as is) says how each works and how to check it.
- `engine/split.py` generates the served catalog from a fuller private source that also holds test
  results and notes; the private source is not part of this repository.

## Where it runs

Any machine that can run Python 3.13 or a container. As a container app (TrueNAS example):

| | |
|---|---|
| Image | `python:3.13-alpine`, command `python3 /app/server.py` |
| Port | host port of your choice to container 8080 |
| Code | mounted read-only in the container |
| Data | a mounted folder: `kern.sqlite`, `backups/` |
| Settings | `KERN_TOKEN` (the sync token), `KERN_KEEP_BACKUPS` (10), `TZ` |

If you put it behind a reverse proxy with sign-in, three paths need to bypass the sign-in, because the
phone cannot sign in: `/api/ingest` and `/api/backup` (both demand the sync token) and `/healthz`.
Everything that reads data stays behind the sign-in.

Requests from the proxy's networks are trusted as signed in. If other containers share those networks, set
`KERN_PROXY_SECRET` (or put it in `proxy.secret` in the data folder) and have the proxy add the header
`X-Kern-Proxy: <secret>` to every request; without the header a request counts as a direct one.

## Reports tab

Problem reports from the app arrive at the separate **kern-reports** service
(`../kern-reports/README.md`). The kern server can mount that folder (`KERN_REPORTS=/reports`).
`GET /api/v1/reports` lists them, `GET /api/v1/reports/<id>/log[?download=1]` gives a log,
`POST /api/v1/reports/<id>/done` toggles done, `DELETE /api/v1/reports/<id>` removes one; the last two need the
`X-Kern-Dash: 1` header (a browser has to ask first, so another site cannot use the sign-in). Reports are not
sealed like the figures.

## Shared strength workouts

`PUT /api/backup?share=<id>` with `Authorization: Bearer <KERN_SHARE_TOKEN>` stores one deflated package per
workout as `data/shares/<id>.kshare` (a resend with the same id replaces it; all shares capped by
`KERN_SHARE_CAP_MB`, 4096). The share key writes only there and reads nothing; the sync token is refused for it.
The same path also takes a shared sleep answer (deflated JSON, schema `kern-sleep-answer/1`), and
`DELETE /api/backup?share=<id>` with the share key removes one share.
Package layout (after `zlib.decompress(data, -15)`): `KERNSHR1`, u32 BE header length, header JSON, then per second
an i32 BE offset and 600 i16 LE values, axis-major (see `KernStrengthShare.swift`).

## Deploying a change

```sh
tar czf /tmp/kern-app.tgz server.py static
# copy to your server, unpack over the code folder, restart the container
KERN_TOKEN=x KERN_DATA=/tmp/kern KERN_PORT=18099 python3 server.py   # to try it locally
```

A change to `static/` alone needs no restart.

## Encryption

The phone seals every figure before it leaves; the server keeps dates, metric names, opaque record ids and the
sealed boxes, and cannot read a value. The key is PBKDF2-SHA256 of the dashboard passphrase (salt
`kern-dashboard-v1`, 600 000 rounds), built into the app as `KernDashKey` at build time from a local key file.
The dashboard asks for the passphrase once per browser and keeps the derived key in IndexedDB, non-extractable;
Browse has "Lock this browser". The passphrase is not stored anywhere; a new one means a new key file and a new
build. Backups were already sealed before this.

## The API

Writes need `Authorization: Bearer <token>`.

- `POST /api/ingest`: JSON, optionally `Content-Encoding: gzip` or `deflate` (raw, what iOS writes). Only
  sealed records (`"v": 2`); a plaintext sync is refused with 400. `metrics[]` (names and units, readable),
  `points[{day, box}]` (every metric's value for that day, sealed; `pointsFull: true` replaces all), `days[{day, box}]`,
  `nights[{id, wakeDay, box}]` with `nightsFrom` (every night waking on or after that day is replaced),
  `workouts[{id, day, box}]` with `workoutsFrom` (a day, same rule), `watchNights[{id, box}]`. A box is
  base64 AES-256-GCM (nonce, ciphertext, tag) with its place (`day|2026-12-01`, `night|<id>`, ...) as additional
  data; ids are HMACs, so they do not give times away. See `StrandiOS/Statement/KernSyncCrypt.swift`.
- `PUT /api/backup?name=<file>[&offset=<n>&total=<n>]`: the raw `.noopbak`, whole or in pieces in any order. The
  piece that completes the set joins them and renames the file. Written to a `.part` file, synced to disk, then
  renamed, so a cut upload never replaces a good backup. The newest ten are kept.
- `GET /api/v1/vault` (every sealed record, gzip when asked), `GET /api/v1/status`, `GET /api/v1/learned` (the
  learned values only) and `GET /healthz`. The dashboard opens the vault
  in the browser and answers its own queries (`api()` in `app.js`).

## Restoring

A backup is a complete `.noopbak`, the same file the app's own export writes. Copy one off the server's data
folder, get it onto the phone (AirDrop, Files), and restore it from
Settings in the app. The dashboard lists the backups but does not offer them for download.

## Known limits

- The dashboard shows a day's detail (hourly energy, the heart rate curve) only for days the phone synced
  on. Earlier days exist as daily figures in Trends and the metric pages.
- Sync runs when the app is open and has refreshed. A phone that never opens the app sends nothing; Browse
  on the dashboard warns when the newest backup is more than three days old.
- The data folder's own snapshot and backup jobs are what protect it against the disk failing.

## Tests

`test_server.py` covers the server with the standard library test runner:
`python3 -m unittest test_server -v`.