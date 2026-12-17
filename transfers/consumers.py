"""
The bridge. Two WebSockets per send: the sender's and the receiver's.

Text frames are JSON control messages; they're forwarded to the other side
(WebRTC offer/answer/ICE, the file list, acks...). Binary frames are only
used by the relay fallback and are forwarded the same way, straight from
memory. Nothing is written to disk.
"""
import json

from channels.db import database_sync_to_async
from channels.generic.websocket import AsyncWebsocketConsumer
from django.conf import settings
from django.core.cache import cache
from django.utils import timezone

from .models import Session
from .utils import scope_ip

MAX_TEXT = 256 * 1024          # control messages (file list, SDP...)
MAX_BINARY = 256 * 1024        # relay chunks


class _Bridge(AsyncWebsocketConsumer):
    session_id = None
    peer = None  # the other side's channel name

    async def forward(self, text=None, data=None):
        if not self.peer:
            return
        await self.channel_layer.send(self.peer, {"type": "relay.frame", "text": text, "data": data})

    async def relay_frame(self, event):
        if event.get("data") is not None:
            await self.send(bytes_data=event["data"])
        else:
            await self.send(text_data=event["text"])

    async def say(self, **payload):
        await self.send(text_data=json.dumps(payload))

    async def receive(self, text_data=None, bytes_data=None):
        if bytes_data is not None:
            if len(bytes_data) <= MAX_BINARY and settings.SENDALL["RELAY"]:
                await self.forward(data=bytes_data)
            return
        if not text_data or len(text_data) > MAX_TEXT:
            return
        try:
            msg = json.loads(text_data)
        except ValueError:
            return
        if isinstance(msg, dict):
            await self.on_control(msg)
            await self.forward(text=text_data)

    async def on_control(self, msg):
        """Peek at control messages to keep session stats (no content)."""
        t = msg.get("t")
        if t == "mode" and msg.get("mode") in ("p2p", "relay"):
            await self.update(mode=msg["mode"], status=Session.TRANSFERRING)
        elif t == "complete":
            await self.update(status=Session.DONE, finished_at=timezone.now())

    @database_sync_to_async
    def update(self, **fields):
        if self.session_id:
            Session.objects.filter(pk=self.session_id).update(**fields)


class SenderConsumer(_Bridge):
    """ws/send/ — opens a session and gets a code."""

    async def connect(self):
        await self.accept()
        session = await database_sync_to_async(Session.open)(self.channel_name, scope_ip(self.scope))
        self.session_id = session.pk
        await self.say(
            t="code",
            code=session.code,
            expires=session.expires_at.isoformat(),
            ice=settings.SENDALL["ICE_SERVERS"],
            relay=settings.SENDALL["RELAY"],
        )

    async def on_control(self, msg):
        if msg.get("t") == "offer-info":  # sender announces what it will send
            files = msg.get("files")
            size = msg.get("size")
            if isinstance(files, int) and isinstance(size, int):
                await self.update(file_count=files, total_size=size, has_message=bool(msg.get("message")))
            return
        await super().on_control(msg)

    async def peer_join(self, event):
        self.peer = event["channel"]
        await self.say(t="peer")

    async def peer_leave(self, event):
        self.peer = None
        await self.say(t="peer-left")

    async def disconnect(self, code):
        if not self.session_id:
            return
        # Read the receiver from the DB: it may have joined a moment ago,
        # before this consumer handled the join event.
        receiver = await self._close()
        if receiver:
            await self.channel_layer.send(receiver, {"type": "sender.leave"})

    @database_sync_to_async
    def _close(self):
        session = Session.objects.filter(pk=self.session_id).first()
        if not session:
            return None
        if session.status != Session.DONE:
            session.status = Session.CANCELLED
            session.finished_at = timezone.now()
            session.save(update_fields=["status", "finished_at"])
            return session.receiver_channel or None
        return None


class ReceiverConsumer(_Bridge):
    """ws/receive/<code>/ — joins the sender holding that code."""

    async def connect(self):
        await self.accept()
        ip = scope_ip(self.scope)
        key = f"sendall:attempts:{ip}"
        cfg = settings.SENDALL
        if cache.get(key, 0) >= cfg["MAX_CODE_ATTEMPTS"]:
            await self.say(t="error", error="Too many attempts. Try again in a few minutes.")
            return await self.close()

        session = await self._claim(self.scope["url_route"]["kwargs"]["code"], ip)
        if session is None:
            cache.set(key, cache.get(key, 0) + 1, cfg["CODE_MINUTES"] * 60)
            await self.say(t="error", error="Code not found or expired.")
            return await self.close()

        self.session_id = session.pk
        self.peer = session.sender_channel
        await self.channel_layer.send(self.peer, {"type": "peer.join", "channel": self.channel_name})
        await self.say(t="joined", ice=cfg["ICE_SERVERS"], relay=cfg["RELAY"])

    @database_sync_to_async
    def _claim(self, code, ip):
        # Atomic: only one receiver can take a waiting code.
        session = Session.objects.joinable().filter(code=code).first()
        if not session:
            return None
        taken = Session.objects.filter(pk=session.pk, status=Session.WAITING).update(
            status=Session.CONNECTED, receiver_channel=self.channel_name,
            receiver_ip=ip, connected_at=timezone.now(),
        )
        return session if taken else None

    async def sender_leave(self, event):
        self.peer = None
        await self.say(t="sender-left")

    async def disconnect(self, code):
        if not self.session_id:
            return
        done = await self._release()
        if self.peer and not done:
            await self.channel_layer.send(self.peer, {"type": "peer.leave"})

    @database_sync_to_async
    def _release(self):
        """Receiver left early: the code becomes joinable again (until it expires)."""
        updated = Session.objects.filter(pk=self.session_id).exclude(
            status__in=[Session.DONE, Session.CANCELLED]
        ).update(status=Session.WAITING, receiver_channel="", mode="")
        return not updated
