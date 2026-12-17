// SendAll service worker: turns bytes arriving from the other browser into a
// normal download, written to disk as they arrive (no size limit, no RAM build-up).
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

const pending = new Map();

self.addEventListener("message", (e) => {
  const d = e.data;
  if (!d || d.t !== "download" || !e.ports[0]) return;
  const port = e.ports[0];
  let ctrl;
  const stream = new ReadableStream({
    start(c) { ctrl = c; },
    cancel() { port.postMessage({ t: "cancelled" }); },
  });
  port.onmessage = (m) => {
    const x = m.data;
    if (x === "end") ctrl.close();
    else if (x === "abort") ctrl.error(new Error("Transfer cancelled"));
    else ctrl.enqueue(new Uint8Array(x));
  };
  pending.set(d.id, { stream, name: d.name, size: d.size });
  port.postMessage({ t: "ready" });
});

// Files shared from another app (Android share sheet) are kept on this device
// and handed to the page; they never reach the server.
const SHARE = "sendall-share";
const takeShare = async (request) => {
  const form = await request.formData();
  const cache = await caches.open(SHARE);
  await Promise.all((await cache.keys()).map((k) => cache.delete(k)));
  const files = form.getAll("files").filter((f) => f instanceof File && f.size >= 0);
  await Promise.all(files.map((f, i) => cache.put(`/_share/${i}`, new Response(f, {
    headers: { "Content-Type": f.type || "application/octet-stream", "X-Name": encodeURIComponent(f.name || `file-${i + 1}`) },
  }))));
  const text = ["title", "text", "url"].map((k) => form.get(k)).filter((v) => typeof v === "string" && v.trim()).join("\n");
  if (text) await cache.put("/_share/text", new Response(text));
  return Response.redirect("/send?shared=1", 303);
};

// A fetch handler is also what makes the site installable.
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;
  if (url.pathname === "/share" && e.request.method === "POST") return e.respondWith(takeShare(e.request).catch(() => Response.redirect("/send", 303)));
  if (!url.pathname.startsWith("/_dl/")) return;
  if (url.pathname === "/_dl/ping") return e.respondWith(new Response("ok"));
  const id = url.pathname.slice(5);
  const item = pending.get(id);
  if (!item) return e.respondWith(new Response("Not found", { status: 404 }));
  pending.delete(id);
  const headers = {
    "Content-Type": "application/octet-stream",
    "Content-Disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(item.name),
    "X-Content-Type-Options": "nosniff",
  };
  if (Number.isFinite(item.size)) headers["Content-Length"] = String(item.size);
  e.respondWith(new Response(item.stream, { headers }));
});
