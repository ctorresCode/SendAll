import io

import qrcode
import qrcode.image.svg
from django.http import HttpResponse
from django.shortcuts import redirect, render
from django.template.loader import render_to_string
from django.urls import reverse
from django.views.decorators.cache import cache_control
from django.views.decorators.http import require_GET


def home(request):
    return render(request, "transfers/home.html")


def receive(request):
    """Form on the home page posts here; the code page does the rest."""
    code = "".join(c for c in request.GET.get("code", "") if c.isdigit())
    if len(code) != 6:
        return redirect(reverse("transfers:home") + "#receive")
    return redirect("transfers:by_code", code=code)


def receive_by_code(request, code):
    return render(request, "transfers/receive.html", {"code": code})


@require_GET
@cache_control(public=True, max_age=600)
def qr_code(request, code):
    link = request.build_absolute_uri(reverse("transfers:by_code", args=[code]))
    img = qrcode.make(link, image_factory=qrcode.image.svg.SvgPathImage, box_size=10, border=1)
    buf = io.BytesIO()
    img.save(buf)
    svg = buf.getvalue().decode()
    return HttpResponse(svg[svg.find("<svg"):], content_type="image/svg+xml")


@require_GET
def service_worker(request):
    """Served from the root so it can stream downloads for the whole site."""
    response = HttpResponse(render_to_string("sw.js"), content_type="application/javascript")
    response["Cache-Control"] = "no-cache"
    response["Service-Worker-Allowed"] = "/"
    return response
