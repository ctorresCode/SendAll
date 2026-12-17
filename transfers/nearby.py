"""
Nearby devices: everyone on the same network (same public IP) sees each
other on the home page. Tapping a device sends it an invite holding a normal
6-digit code, so the transfer itself goes through the usual send/receive bridge.

Only presence goes through here: a random id, a device name, a device type.
"""
import json
import re
import secrets

from channels.generic.websocket import AsyncWebsocketConsumer

from .utils import network_key, scope_ip

ADJECTIVES = [
    "Blue", "Swift", "Quiet", "Brave", "Lucky", "Sunny", "Calm", "Bold", "Clever", "Happy",
    "Bright", "Gentle", "Rapid", "Silver", "Golden", "Cosmic", "Polar", "Wild", "Noble", "Witty",
]
ANIMALS = [
    "Fox", "Tiger", "Panda", "Otter", "Falcon", "Koala", "Wolf", "Dolphin", "Owl", "Lynx",
    "Penguin", "Rabbit", "Eagle", "Turtle", "Bear", "Jaguar", "Heron", "Whale", "Gecko", "Bison",
]
DEVICES = {"phone", "tablet", "laptop"}
MESSAGES = {"invite", "decline", "cancel"}
MAX_TEXT = 4096
KEY = re.compile(r"[0-9a-f]{32}")


def random_name():
    return f"{secrets.choice(ADJECTIVES)} {secrets.choice(ANIMALS)}"


def valid_name(name):
    parts = name.split(" ") if isinstance(name, str) else []
    return len(parts) == 2 and parts[0] in ADJECTIVES and parts[1] in ANIMALS


class NearbyConsumer(AsyncWebsocketConsumer):
    """ws/nearby/ — presence for one network, plus invites between its devices."""

    me = None
    key = None

    async def connect(self):
        self.room = "nearby." + network_key(scope_ip(self.scope))
        self.peers = {}  # id -> channel name, learned only from this room
        await self.accept()

    async def say(self, **payload):
        await self.send(text_data=json.dumps(payload))

    async def receive(self, text_data=None, bytes_data=None):
        if not text_data or len(text_data) > MAX_TEXT:
            return
        try:
            msg = json.loads(text_data)
        except ValueError:
            return
        if not isinstance(msg, dict):
            return
        t = msg.get("t")
        if t == "hello" and self.me is None:
            name = msg.get("name")
            device = msg.get("device")
            # One presence per device: a new tab replaces the device's older ones.
            key = msg.get("key")
            self.key = key if isinstance(key, str) and KEY.fullmatch(key) else secrets.token_hex(16)
            self.me = {
                "id": secrets.token_hex(8),
                "name": name if valid_name(name) else random_name(),
                "device": device if device in DEVICES else "laptop",
            }
            await self.say(t="me", **self.me)
            await self.channel_layer.group_add(self.room, self.channel_name)
            await self.channel_layer.group_send(
                self.room, {"type": "nearby.hello", "peer": self.me, "key": self.key, "channel": self.channel_name}
            )
        elif t == "to" and self.me:
            target = self.peers.get(msg.get("id"))
            body = msg.get("msg")
            if target and isinstance(body, dict) and body.get("t") in MESSAGES:
                await self.channel_layer.send(target, {"type": "nearby.msg", "from": self.me["id"], "msg": body})

    async def disconnect(self, code):
        await self.leave_room()

    async def leave_room(self):
        if self.me:
            me, self.me = self.me, None
            self.peers = {}
            await self.channel_layer.group_discard(self.room, self.channel_name)
            await self.channel_layer.group_send(self.room, {"type": "nearby.bye", "id": me["id"]})

    # --- events from the room ---
    async def nearby_hello(self, event):
        if event["channel"] == self.channel_name or not self.me:
            return
        if event.get("key") == self.key:  # same device, newer tab: step aside now
            await self.leave_room()
            await self.say(t="replaced")
            await self.close()
            return
        self.peers[event["peer"]["id"]] = event["channel"]
        await self.say(t="join", peer=event["peer"])
        # Introduce ourselves to the newcomer.
        await self.channel_layer.send(
            event["channel"], {"type": "nearby.here", "peer": self.me, "channel": self.channel_name}
        )

    async def nearby_here(self, event):
        self.peers[event["peer"]["id"]] = event["channel"]
        await self.say(t="join", peer=event["peer"])

    async def nearby_bye(self, event):
        if self.peers.pop(event["id"], None):
            await self.say(t="leave", id=event["id"])

    async def nearby_msg(self, event):
        if event["from"] in self.peers:
            await self.say(t="msg", **{"from": event["from"]}, msg=event["msg"])
