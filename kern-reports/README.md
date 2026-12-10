# kern-reports: problem reports from the app

Kern 1.1.4, 10 Dec 2026. "Send a report" (Settings › Help) posts here. A separate service from the Kern sync server
on purpose: its own container, port, folder, key and reverse-proxy address. It can only store reports. It has no
access to the sync database or the backups.

| | |
|---|---|
| Code | `reports.py` (stdlib only), mounted read-only in the container |
| App | a small Python container, `python:3.13-alpine`, host port of your choice to 8080 |
| Data | a mounted folder holding `K-XXXX.json`, `K-XXXX.log.gz`, `K-XXXX.done` per report |
| Key | one shared secret read at start from a key file outside the code folder; the app is built with the same key (`KernReportsKey`) |
| Address | behind your own reverse proxy, sign-in on, bypass rules only for `/r` and `/healthz` |

## Endpoints

- `POST /r`: the app posts one report (JSON body, `Authorization: Bearer <key>`). Stored as
  `K-XXXX.json` with the log gzipped beside it.
- `GET /healthz`: liveness.
- Everything else is the sync server's job (listing, marking done, deleting) via the mounts described in
  `../kern-server/README.md`.

## Symbolication

`symbolicate.py` / `symbolicate.sh` turn a crash log's memory addresses into file and line using the app's
dSYM (same build as the phone's install). Keep the dSYM next to the build that produced the report;
the script reads `KernReportsKey`-protected addresses only from a local crash log you hand it.

## Notes

- The service never reads anything back except through the sync server's dashboard endpoints.
- Reports stay on the machine that runs this. Nothing is forwarded anywhere else.