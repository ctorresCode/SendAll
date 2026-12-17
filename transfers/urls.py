from django.urls import path, re_path
from django.views.generic import RedirectView

from . import views

app_name = "transfers"

urlpatterns = [
    path("", views.home, name="home"),
    path("send", views.home, name="send"),
    path("receive", views.receive, name="receive"),
    # Old or hand-typed links with a trailing slash
    path("send/", RedirectView.as_view(pattern_name="transfers:send", permanent=True)),
    path("receive/", RedirectView.as_view(pattern_name="transfers:receive", permanent=True, query_string=True)),
    re_path(r"^(?P<code>\d{6})/$", views.receive_by_code, name="by_code"),
    re_path(r"^qr/(?P<code>\d{6})\.svg$", views.qr_code, name="qr"),
    path("sw.js", views.service_worker, name="sw"),
    path("manifest.webmanifest", views.manifest, name="manifest"),
    path("share", views.share, name="share"),
    # Browsers and crawlers ask for /favicon.ico on their own
    path("favicon.ico", views.favicon),
]
