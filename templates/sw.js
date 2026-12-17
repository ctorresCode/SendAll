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

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin || !url.pathname.startsWith("/_dl/")) return;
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
