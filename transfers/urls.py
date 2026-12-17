from django.urls import path, re_path

from . import views

app_name = "transfers"

urlpatterns = [
    path("", views.home, name="home"),
    path("receive/", views.receive, name="receive"),
    re_path(r"^(?P<code>\d{6})/$", views.receive_by_code, name="by_code"),
    re_path(r"^qr/(?P<code>\d{6})\.svg$", views.qr_code, name="qr"),
    path("sw.js", views.service_worker, name="sw"),
]
