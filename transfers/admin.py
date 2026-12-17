from django.contrib import admin
from django.template.defaultfilters import filesizeformat
from django.utils.html import format_html

from .models import Session

COLORS = {
    "waiting": "#8a99ad",
    "connected": "#21A5FF",
    "transferring": "#1A75FF",
    "done": "#16a34a",
    "cancelled": "#ef4444",
}


@admin.register(Session)
class SessionAdmin(admin.ModelAdmin):
    list_display = ("code", "status_badge", "mode", "file_count", "size_col", "duration_col",
                    "sender_ip", "receiver_ip", "created_at")
    list_filter = ("status", "mode", "created_at")
    search_fields = ("code", "sender_ip", "receiver_ip")
    date_hierarchy = "created_at"
    readonly_fields = [f.name for f in Session._meta.fields]
    list_per_page = 50

    @admin.display(description="status", ordering="status")
    def status_badge(self, obj):
        return format_html(
            '<span style="background:{};color:#fff;padding:2px 10px;border-radius:999px;font-size:11px">{}</span>',
            COLORS.get(obj.status, "#666"), obj.get_status_display(),
        )

    @admin.display(description="size", ordering="total_size")
    def size_col(self, obj):
        return filesizeformat(obj.total_size)

    @admin.display(description="duration")
    def duration_col(self, obj):
        d = obj.duration
        return f"{d.total_seconds():.0f}s" if d else "—"

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False
