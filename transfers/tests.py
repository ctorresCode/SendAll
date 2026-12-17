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


class HistoryTests(TestCase):
    def test_old_sessions_are_deleted(self):
        from datetime import timedelta
        from django.utils import timezone
        stuck = Session.open("x")  # left "transferring" by a restart
        Session.objects.filter(pk=stuck.pk).update(
            status=Session.TRANSFERRING, sender_ip="1.2.3.4", created_at=timezone.now() - timedelta(days=8))
        fresh = Session.open("y")
        self.assertFalse(Session.objects.filter(pk=stuck.pk).exists())
        self.assertTrue(Session.objects.filter(pk=fresh.pk).exists())


class PageTests(TestCase):
    def test_pages(self):
        r = self.client.get(reverse("transfers:home"))
        self.assertContains(r, "Send<b>All</b>")
        self.assertContains(self.client.get("/123456/"), 'data-code="123456"')
        self.assertRedirects(self.client.get("/receive?code=12 34 56"), "/123456/", fetch_redirect_response=False)
        self.assertRedirects(self.client.get("/receive?code=12"), "/receive", fetch_redirect_response=False)
        # /send and /receive are real pages with the right tab open
        self.assertContains(self.client.get("/send"), 'data-tab="send" data-href="/send" aria-selected="true"')
        r = self.client.get("/receive")
        self.assertContains(r, 'data-tab="receive" data-href="/receive" aria-selected="true"')
        self.assertContains(r, '<form id="send" class="stack hidden"')
        self.assertRedirects(self.client.get("/receive/?code=123456"), "/receive?code=123456",
                             status_code=301, fetch_redirect_response=False)

    def test_qr_and_service_worker(self):
        r = self.client.get("/qr/123456.svg")
        self.assertEqual(r["Content-Type"], "image/svg+xml")
        self.assertTrue(r.content.startswith(b"<svg"))
        r = self.client.get("/sw.js")
        self.assertEqual(r["Service-Worker-Allowed"], "/")
        self.assertIn(b"/_dl/", r.content)

    def test_installable_app(self):
        self.assertContains(self.client.get("/"), 'rel="manifest" href="/manifest.webmanifest"')
        r = self.client.get("/manifest.webmanifest")
        self.assertEqual(r["Content-Type"], "application/manifest+json")
        data = json.loads(r.content)
        self.assertEqual((data["display"], data["start_url"], data["share_target"]["action"]), ("standalone", "/", "/share"))
        self.assertEqual({i["sizes"] for i in data["icons"]}, {"192x192", "512x512"})
        for icon in data["icons"]:
            self.assertTrue(icon["src"].startswith("/static/img/"))
        # without the service worker, a share just opens the send page
        self.assertRedirects(self.client.post("/share"), "/send", fetch_redirect_response=False)
        self.assertIn(b"/share", self.client.get("/sw.js").content)
        self.assertRedirects(self.client.get("/favicon.ico"), "/static/img/favicon-48.png",
                             status_code=301, fetch_redirect_response=False)
        home = self.client.get("/")
        for f in ("favicon.svg", "favicon-48.png", "apple-touch-icon.png"):
            self.assertContains(home, f"/static/img/{f}")

    def test_link_preview(self):
        home = self.client.get("/")
        self.assertContains(home, '<meta property="og:title" content="SendAll">')
        self.assertContains(home, '<meta property="og:image" content="http://testserver/static/img/og.png">')
        self.assertContains(home, '<meta name="twitter:card" content="summary_large_image">')
        code = self.client.get("/123456/")
        self.assertContains(code, '<meta property="og:title" content="Files are waiting for you">')
        self.assertContains(code, '<meta property="og:url" content="http://testserver/123456/">')
        # behind Railway's proxy the links must be https
        with self.settings(SECURE_PROXY_SSL_HEADER=("HTTP_X_FORWARDED_PROTO", "https"), ALLOWED_HOSTS=["usesendall.com"]):
            r = self.client.get("/123456/", HTTP_X_FORWARDED_PROTO="https", HTTP_HOST="usesendall.com")
            self.assertContains(r, 'content="https://usesendall.com/static/img/og.png"')
            self.assertContains(r, 'content="https://usesendall.com/123456/"')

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


async def nearby(ip, name="", device="laptop"):
    ws = WebsocketCommunicator(app, "/ws/nearby/", headers=[(b"x-forwarded-for", ip.encode())])
    ok, _ = await ws.connect()
    assert ok
    await ws.send_to(text_data=json.dumps({"t": "hello", "name": name, "device": device}))
    me = await recv(ws)
    assert me["t"] == "me"
    return ws, me


class NearbyTests(TestCase):
    async def test_same_network_devices_see_each_other_and_invite(self):
        pc, pc_me = await nearby("10.0.0.1", "Blue Fox")
        self.assertEqual(pc_me["name"], "Blue Fox")
        # The proxy appends the real address last; a faked first entry is ignored.
        phone, phone_me = await nearby("6.6.6.6, 10.0.0.1", "Admin Support", "phone")
        self.assertNotEqual(phone_me["name"], "Admin Support")  # only generated names
        self.assertEqual(phone_me["device"], "phone")

        self.assertEqual((await recv(pc))["peer"]["id"], phone_me["id"])
        self.assertEqual((await recv(phone))["peer"]["id"], pc_me["id"])

        other, _ = await nearby("10.0.0.2")
        self.assertTrue(await pc.receive_nothing(timeout=0.2))

        invite = {"t": "invite", "code": "123456", "files": 1, "size": 9, "first": "a.txt", "message": False}
        await pc.send_to(text_data=json.dumps({"t": "to", "id": phone_me["id"], "msg": invite}))
        got = await recv(phone)
        self.assertEqual((got["t"], got["from"], got["msg"]), ("msg", pc_me["id"], invite))

        # Other networks can't be reached, and only known message types pass.
        await other.send_to(text_data=json.dumps({"t": "to", "id": phone_me["id"], "msg": {"t": "invite"}}))
        await pc.send_to(text_data=json.dumps({"t": "to", "id": phone_me["id"], "msg": {"t": "evil"}}))
        self.assertTrue(await phone.receive_nothing(timeout=0.2))

        await phone.disconnect()
        self.assertEqual(await recv(pc), {"t": "leave", "id": phone_me["id"]})
        await pc.disconnect()
        await other.disconnect()

    def test_ipv6_devices_share_a_network(self):
        from .utils import network_key
        self.assertEqual(network_key("2001:db8:1:2::10"), network_key("2001:db8:1:2:abcd::1"))
        self.assertNotEqual(network_key("2001:db8:1:2::10"), network_key("2001:db8:1:3::10"))
        self.assertEqual(network_key("::ffff:10.0.0.1"), network_key("10.0.0.1"))


class NearbySameDeviceTests(TestCase):
    async def test_new_tab_replaces_old_tab_of_same_device(self):
        key = "ab" * 16
        pc, pc_me = await nearby("10.0.0.9")
        tab1 = WebsocketCommunicator(app, "/ws/nearby/", headers=[(b"x-forwarded-for", b"10.0.0.9")])
        await tab1.connect()
        await tab1.send_to(text_data=json.dumps({"t": "hello", "name": "Calm Whale", "device": "phone", "key": key}))
        first = await recv(tab1)
        self.assertEqual((await recv(pc))["peer"]["id"], first["id"])
        await recv(tab1)  # pc introduces itself

        tab2 = WebsocketCommunicator(app, "/ws/nearby/", headers=[(b"x-forwarded-for", b"10.0.0.9")])
        await tab2.connect()
        await tab2.send_to(text_data=json.dumps({"t": "hello", "name": "Calm Whale", "device": "phone", "key": key}))
        second = await recv(tab2)
        self.assertEqual(await recv(tab1), {"t": "replaced"})
        events = [await recv(pc), await recv(pc)]
        self.assertIn({"t": "leave", "id": first["id"]}, events)
        self.assertIn(second["id"], [e.get("peer", {}).get("id") for e in events])
        # the new tab sees the pc, but never its own device
        self.assertEqual((await recv(tab2))["peer"]["id"], pc_me["id"])
        self.assertTrue(await tab2.receive_nothing(timeout=0.2))
        await tab2.disconnect()
        await pc.disconnect()
