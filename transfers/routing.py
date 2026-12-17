from django.urls import re_path

from . import consumers, nearby

websocket_urlpatterns = [
    re_path(r"^ws/nearby/$", nearby.NearbyConsumer.as_asgi()),
    re_path(r"^ws/send/$", consumers.SenderConsumer.as_asgi()),
    re_path(r"^ws/receive/(?P<code>\d{6})/$", consumers.ReceiverConsumer.as_asgi()),
]
