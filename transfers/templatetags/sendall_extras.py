from django import template
from django.templatetags.static import static
from django.utils.html import format_html

register = template.Library()


@register.simple_tag
def icon(name, size=18, cls=""):
    """Lucide icon from the cached SVG sprite."""
    return format_html(
        '<svg class="i {}" width="{}" height="{}" aria-hidden="true"><use href="{}#{}"></use></svg>',
        cls, size, size, static("img/icons.svg"), name,
    )
