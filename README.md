# Kern server and reports

Two small self-hosted Python services that pair with the Kern iPhone app. Both are standard
library only, with no build step and no dependencies.

- **`kern-server/`**: the sync server and web dashboard. The app seals every figure before it
  leaves the phone (AES-256-GCM); the server stores dates, metric names and opaque sealed boxes
  and cannot read a value. It keeps uploaded backups and serves a read-only dashboard in the
  app's look, plus an Engine tab describing every algorithm the app runs. See
  [`kern-server/README.md`](kern-server/README.md).
- **`kern-reports/`**: a separate tiny service that only stores problem reports sent from the
  app's Settings → Help. It has no access to the sync database or the backups. See
  [`kern-reports/README.md`](kern-reports/README.md).

## Run locally

```sh
cd kern-server
KERN_TOKEN=x KERN_DATA=/tmp/kern KERN_PORT=18099 python3 server.py
python3 -m unittest test_server -v
```

Both are designed to run behind your own reverse proxy with sign-in; the paths the phone needs
(`/api/ingest`, `/api/backup`, `/healthz`, `/r`) bypass the sign-in but demand their own tokens.

## License

PolyForm Noncommercial 1.0.0. See [LICENSE](LICENSE), [NOTICE](NOTICE) and
[ATTRIBUTION.md](ATTRIBUTION.md).