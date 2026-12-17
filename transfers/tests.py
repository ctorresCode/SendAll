import json

from channels.routing import URLRouter
from channels.testing import WebsocketCommunicator
from django.contrib.auth.models import User
from django.core.cache import cache
from django.test import TestCase
from django.urls import reverse

from .models import Session
from .routing import websocket_urlpatterns

app = URLRouter(websocket_urlpatterns)


async def connect(path):
    ws = WebsocketCommunicator(app, path)
    ok, _ = await ws.connect()
    assert ok
    return ws


async def recv(ws):
    return json.loads(await ws.receive_from(timeout=2))


class PageTests(TestCase):
    def test_pages(self):
        r = self.client.get(reverse("transfers:home"))
        self.assertContains(r, "Send<b>All</b>")
        self.assertContains(self.client.get("/123456/"), 'data-code="123456"')
        self.assertRedirects(self.client.get("/receive/?code=12 34 56"), "/123456/", fetch_redirect_response=False)
        self.assertRedirects(self.client.get("/receive/?code=12"), "/#receive", fetch_redirect_response=False)

    def test_qr_and_service_worker(self):
        r = self.client.get("/qr/123456.svg")
        self.assertEqual(r["Content-Type"], "image/svg+xml")
        self.assertTrue(r.content.startswith(b"<svg"))
        r = self.client.get("/sw.js")
        self.assertEqual(r["Service-Worker-Allowed"], "/")
        self.assertIn(b"/_dl/", r.content)

    def test_admin(self):
        admin = User.objects.create_superuser("admin", "a@example.com", "x")
        self.client.force_login(admin)
        Session.objects.create(code="111111", expires_at="2030-01-01T00:00Z")
        self.assertEqual(self.client.get(reverse("admin:transfers_session_changelist")).status_code, 200)


class BridgeTests(TestCase):
    def setUp(self):
        cache.clear()

    async def test_full_relay_flow(self):
        sender = await connect("/ws/send/")
        hello = await recv(sender)
        self.assertEqual(hello["t"], "code")
        code = hello["code"]
        self.assertEqual(len(code), 6)
        self.assertTrue(hello["ice"])
        await sender.send_to(text_data=json.dumps({"t": "offer-info", "files": 1, "size": 5, "message": False}))

        receiver = await connect(f"/ws/receive/{code}/")
        self.assertEqual((await recv(receiver))["t"], "joined")
        self.assertEqual((await recv(sender))["t"], "peer")

        # a second receiver can't take the same code
        intruder = await connect(f"/ws/receive/{code}/")
        self.assertEqual((await recv(intruder))["t"], "error")

        manifest = {"t": "manifest", "files": [{"name": "a.bin", "size": 5, "type": ""}], "message": "hi"}
        await sender.send_to(text_data=json.dumps(manifest))
        self.assertEqual(await recv(receiver), manifest)

        await receiver.send_to(text_data=json.dumps({"t": "accept"}))
        self.assertEqual((await recv(sender))["t"], "accept")

        await sender.send_to(text_data=json.dumps({"t": "mode", "mode": "relay"}))
        self.assertEqual((await recv(receiver))["mode"], "relay")
        await sender.send_to(bytes_data=b"hello")
        self.assertEqual(await receiver.receive_from(timeout=2), b"hello")

        await receiver.send_to(text_data=json.dumps({"t": "complete"}))
        self.assertEqual((await recv(sender))["t"], "complete")
        await receiver.disconnect()
        await sender.disconnect()

        s = await Session.objects.aget(code=code)
        self.assertEqual((s.status, s.mode, s.file_count, s.total_size), ("done", "relay", 1, 5))
        self.assertIsNotNone(s.finished_at)

    async def test_wrong_code(self):
        receiver = await connect("/ws/receive/000000/")
        msg = await recv(receiver)
        self.assertEqual(msg["t"], "error")
        self.assertIn("not found", msg["error"])

    async def test_receiver_leaves_then_another_can_join(self):
        sender = await connect("/ws/send/")
        code = (await recv(sender))["code"]
        first = await connect(f"/ws/receive/{code}/")
        await recv(first)
        await recv(sender)
        await first.disconnect()
        self.assertEqual((await recv(sender))["t"], "peer-left")
        second = await connect(f"/ws/receive/{code}/")
        self.assertEqual((await recv(second))["t"], "joined")
        self.assertEqual((await recv(sender))["t"], "peer")
        await second.disconnect()
        await sender.disconnect()

    async def test_sender_leaves(self):
        sender = await connect("/ws/send/")
        code = (await recv(sender))["code"]
        receiver = await connect(f"/ws/receive/{code}/")
        await recv(receiver)
        await sender.disconnect()
        self.assertEqual((await recv(receiver))["t"], "sender-left")
        s = await Session.objects.aget(code=code)
        self.assertEqual(s.status, "cancelled")
        await receiver.disconnect()

    async def test_code_guessing_is_limited(self):
        for _ in range(20):
            ws = await connect("/ws/receive/999999/")
            await recv(ws)
        ws = await connect("/ws/receive/999999/")
        self.assertIn("Too many attempts", (await recv(ws))["error"])
