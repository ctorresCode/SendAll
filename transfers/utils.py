import hashlib
import ipaddress
import secrets

from django.conf import settings


def generate_code() -> str:
    return f"{secrets.randbelow(10**6):06d}"


def _last(forwarded: str) -> str:
    # The proxy in front of us (Railway, nginx) appends the real client address
    # last; anything before it was sent by the client and can be faked.
    return forwarded.split(",")[-1].strip()


def client_ip(request):
    forwarded = request.META.get("HTTP_X_FORWARDED_FOR")
    if forwarded:
        return _last(forwarded)
    return request.META.get("REMOTE_ADDR")


def scope_ip(scope):
    for name, value in scope.get("headers", []):
        if name == b"x-forwarded-for":
            return _last(value.decode())
    client = scope.get("client")
    return client[0] if client else None


def network_key(ip) -> str:
    """Devices behind the same router share a public IPv4 address, or an IPv6 /64."""
    try:
        addr = ipaddress.ip_address(ip or "")
        if addr.version == 6 and addr.ipv4_mapped:
            addr = addr.ipv4_mapped
        net = str(ipaddress.ip_network(f"{addr}/64", strict=False)) if addr.version == 6 else str(addr)
    except ValueError:
        net = "unknown"
    return hashlib.sha256(f"{settings.SECRET_KEY}:{net}".encode()).hexdigest()[:24]
