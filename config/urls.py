from django.contrib import admin
from django.urls import include, path

admin.site.site_header = "SendAll Admin"
admin.site.site_title = "SendAll Admin"
admin.site.index_title = "Dashboard"

urlpatterns = [
    path("admin/", admin.site.urls),
    path("", include("transfers.urls")),
]
