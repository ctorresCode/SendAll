# SendAll

Send files straight to another device with a 6-digit code, link or QR.
Nothing is stored on the server: SendAll only connects the two browsers.

## How it works

1. The sender picks files and gets a code (valid for 10 minutes).
2. The receiver enters the code and clicks Download.
3. Files go browser to browser over WebRTC. The sender keeps the page open
   until it finishes; closing it cancels the transfer.

If a network blocks direct connections, bytes are relayed through the
server's memory over the same WebSocket. They are never written to disk.
Receivers save straight to disk through a service worker, so any file size works.

**Nearby devices.** Devices on the same network (same public IPv4, or IPv6 /64)
see each other on the home page under a random name like "Blue Fox". Tapping one
sends it an invite holding a fresh code; accepting starts the download. Devices on
mobile data or on networks that isolate clients won't show up, so use the code.

Files can also be dropped anywhere on the page or pasted with Ctrl+V.

## Setup

```bash
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
python manage.py migrate
python manage.py createsuperuser
python manage.py runserver
```

Tests: `python manage.py test transfers`

The admin shows session stats only (code, status, direct/relay, file count, size).
File names and contents never reach the server's database or disk.

## Production

Run with an ASGI server, behind HTTPS (required for service workers and clipboard):

```bash
set DJANGO_DEBUG=0
set DJANGO_SECRET_KEY=...
set DJANGO_ALLOWED_HOSTS=example.com
python manage.py collectstatic
daphne -b 0.0.0.0 -p 8000 config.asgi:application
```

- More than one process or server: `pip install channels-redis` and set `REDIS_URL`.
- nginx must pass WebSockets (`proxy_http_version 1.1`, `Upgrade` and `Connection` headers).
- For more direct (non-relayed) transfers, run a TURN server (e.g. coturn) and set
  `SENDALL_ICE_SERVERS`, or set `SENDALL["RELAY"] = False` to never relay.

## Railway

The repo includes a `Dockerfile`, `start.sh` and `railway.json`. The container runs migrations on startup and then serves the app with daphne on `$PORT`.

1. Push the repo to GitHub. In Railway, go to **New Project → Deploy from GitHub repo**.
2. Add a **PostgreSQL** database. This sets `DATABASE_URL`; without it, SQLite is used and data is lost on every deploy.
3. Set the service variables:
   - `DJANGO_SECRET_KEY` (required): a long random string.
   - `DJANGO_SUPERUSER_USERNAME`, `DJANGO_SUPERUSER_EMAIL`, `DJANGO_SUPERUSER_PASSWORD` (optional): the admin user is created on first start.
   - `SENDALL_ICE_SERVERS` (optional): TURN servers as JSON.
4. Go to **Settings → Networking → Generate Domain**. The domain is added to `ALLOWED_HOSTS` and `CSRF_TRUSTED_ORIGINS` automatically.

Keep 1 replica. To run more, add Redis, install `channels-redis` and set `REDIS_URL`.
