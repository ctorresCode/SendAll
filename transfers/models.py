from datetime import timedelta

from django.conf import settings
from django.db import models
from django.utils import timezone

from .utils import generate_code


class SessionQuerySet(models.QuerySet):
    def joinable(self):
        """Waiting for a receiver and not expired."""
        return self.filter(status=Session.WAITING, expires_at__gt=timezone.now())

    def live(self):
        """Holds a code: waiting (not expired) or in progress."""
        return self.filter(
            models.Q(status=Session.WAITING, expires_at__gt=timezone.now())
            | models.Q(status__in=[Session.CONNECTED, Session.TRANSFERRING])
        )


class Session(models.Model):
    """One send: a sender, a code and at most one receiver.

    Only metadata is kept (counts, sizes, timing). File names and contents
    never reach the database or the disk.
    """

    WAITING, CONNECTED, TRANSFERRING, DONE, CANCELLED = "waiting", "connected", "transferring", "done", "cancelled"
    STATUS_CHOICES = [
        (WAITING, "Waiting"),
        (CONNECTED, "Connected"),
        (TRANSFERRING, "Transferring"),
        (DONE, "Done"),
        (CANCELLED, "Cancelled"),
    ]
    MODE_CHOICES = [("p2p", "Direct"), ("relay", "Relay")]

    code = models.CharField(max_length=6, db_index=True)
    status = models.CharField(max_length=12, choices=STATUS_CHOICES, default=WAITING, db_index=True)
    mode = models.CharField(max_length=5, choices=MODE_CHOICES, blank=True)
    file_count = models.PositiveIntegerField(default=0)
    total_size = models.BigIntegerField("total size (bytes)", default=0)
    has_message = models.BooleanField(default=False)

    sender_channel = models.CharField(max_length=255, blank=True, editable=False)
    receiver_channel = models.CharField(max_length=255, blank=True, editable=False)
    sender_ip = models.GenericIPAddressField(null=True, blank=True)
    receiver_ip = models.GenericIPAddressField(null=True, blank=True)

    created_at = models.DateTimeField(auto_now_add=True)
    expires_at = models.DateTimeField()
    connected_at = models.DateTimeField(null=True, blank=True)
    finished_at = models.DateTimeField(null=True, blank=True)

    objects = SessionQuerySet.as_manager()

    class Meta:
        ordering = ["-created_at"]

    def __str__(self):
        return f"{self.code} · {self.get_status_display()}"

    @classmethod
    def open(cls, sender_channel, sender_ip=None):
        minutes = settings.SENDALL["CODE_MINUTES"]
        # Keep only recent history: old rows (with their IP addresses) go away, and so do
        # sessions left "in progress" by a restart, which would otherwise hold their code forever.
        cls.objects.filter(created_at__lt=timezone.now() - timedelta(days=settings.SENDALL["KEEP_DAYS"])).delete()
        for _ in range(100):
            code = generate_code()
            if not cls.objects.live().filter(code=code).exists():
                return cls.objects.create(
                    code=code,
                    sender_channel=sender_channel,
                    sender_ip=sender_ip,
                    expires_at=timezone.now() + timedelta(minutes=minutes),
                )
        raise RuntimeError("No free code available")

    @property
    def duration(self):
        if self.connected_at and self.finished_at:
            return self.finished_at - self.connected_at
        return None
