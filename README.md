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
