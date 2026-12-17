(() => {
  "use strict";
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const root = document.documentElement;
  const sprite = document.body.dataset.icons;
  const icon = (name, size = 18) => `<svg class="i" width="${size}" height="${size}" aria-hidden="true"><use href="${sprite}#${name}"></use></svg>`;
  const show = (el, on = true) => el && el.classList.toggle("hidden", !on);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------- UI basics ----------
  const themeBtn = $("#theme");
  const paintTheme = () => themeBtn && (themeBtn.innerHTML = icon(root.dataset.theme === "dark" ? "sun" : "moon"));
  paintTheme();
  themeBtn?.addEventListener("click", () => {
    root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
    localStorage.setItem("theme", root.dataset.theme);
    paintTheme();
  });

  const toastEl = $("#toast");
  const toast = (msg) => {
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    clearTimeout(toastEl.t);
    toastEl.t = setTimeout(() => toastEl.classList.remove("show"), 1800);
  };

  const copyText = async (value) => {
    try { await navigator.clipboard.writeText(value); }
    catch {
      const ta = Object.assign(document.createElement("textarea"), { value });
      document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove();
    }
    toast("Copied");
  };
  document.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-copy]");
    if (!btn) return;
    const src = btn.dataset.copy;
    copyText((src.startsWith("#") ? ($(src).value ?? $(src).textContent) : src).trim());
  });

  const tabs = $$("[role=tab]");
  const selectTab = (id) => tabs.forEach((t) => {
    const on = t.dataset.tab === id;
    t.setAttribute("aria-selected", on);
    show($("#" + t.dataset.tab), on);
    if (on && id === "receive") $("#receive .code-input")?.focus();
  });
  // Tabs switch in place; the address follows (/send, /receive).
  const openTab = (id) => {
    selectTab(id);
    const t = tabs.find((x) => x.dataset.tab === id);
    if (t && location.pathname !== t.dataset.href) history.replaceState(null, "", t.dataset.href);
  };
  tabs.forEach((t) => t.addEventListener("click", () => openTab(t.dataset.tab)));
  if (tabs.length && ["#send", "#receive"].includes(location.hash)) openTab(location.hash.slice(1)); // old links

  $$(".code-input").forEach((input) => input.addEventListener("input", () => {
    input.value = input.value.replace(/\D/g, "").slice(0, 6);
    if (input.value.length === 6) input.form.requestSubmit();
  }));

  // ---------- app (install, service worker) ----------
  // The service worker streams downloads to disk and makes SendAll installable.
  // Safari and insecure origins skip it; downloads there fall back to memory.
  const isSafari = /^((?!chrome|android).)*safari/i.test(navigator.userAgent);
  let swReg = null, swReady = Promise.resolve();
  if ("serviceWorker" in navigator && window.isSecureContext && !isSafari) {
    swReady = navigator.serviceWorker.register("/sw.js", { scope: "/" }).then(() => navigator.serviceWorker.ready)
      .then((r) => (swReg = r)).catch(() => {});
  }
  const installBtn = $("#install");
  let installPrompt = null;
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    installPrompt = e;
    show(installBtn);
  });
  installBtn?.addEventListener("click", async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    await installPrompt.userChoice.catch(() => {});
    installPrompt = null;
    show(installBtn, false);
  });
  window.addEventListener("appinstalled", () => { installPrompt = null; show(installBtn, false); });

  // ---------- helpers ----------
  const human = (b) => {
    const u = ["B", "KB", "MB", "GB", "TB"]; let i = 0;
    while (b >= 1024 && i < 4) { b /= 1024; i++; }
    return `${b.toFixed(i ? 1 : 0)} ${u[i]}`;
  };
  const duration = (s) => (s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor(s % 3600 / 60)}m`
    : s >= 60 ? `${Math.floor(s / 60)}m ${Math.floor(s % 60)}s` : `${Math.max(1, Math.ceil(s))}s`);
  const kindIcon = (f) => {
    const t = f.type || "";
    if (t.startsWith("image/")) return "image";
    if (t.startsWith("video/")) return "video";
    if (t.startsWith("audio/")) return "music";
    if (/\.(zip|rar|7z|tar|gz)$/i.test(f.name)) return "archive";
    if (t === "application/pdf" || t.startsWith("text/")) return "file-text";
    return "file";
  };
  const fileRow = (f, removable) => {
    const li = document.createElement("li");
    li.innerHTML = `${icon(kindIcon(f))}<span class="name"></span><span class="size">${human(f.size)}</span>` +
      (removable ? `<button type="button" class="icon-btn" aria-label="Remove">${icon("x")}</button>` : "");
    $(".name", li).textContent = f.name;
    return li;
  };
  const wsURL = (path) => (location.protocol === "https:" ? "wss://" : "ws://") + location.host + path;

  let wake = null;
  const keepAwake = async (on) => {
    try {
      if (on && "wakeLock" in navigator && !wake) wake = await navigator.wakeLock.request("screen");
      if (!on && wake) { await wake.release(); wake = null; }
    } catch {}
  };

  // Progress bar + "1.2 GB of 4 GB, 25 MB/s, 2m left".
  // The bar glides toward the real value every frame instead of jumping, shows an
  // indeterminate stripe while connecting (no bytes yet), and finish() fills it to
  // 100% and holds it a moment so the end is visible.
  const progress = (box) => {
    const bar = $(".bar", box), fill = $(".bar > div", box), done = $(".progress-done", box), speed = $(".progress-speed", box);
    let started = 0, shown = 0, target = 0, total = 0, raf = 0, lastText = 0;
    const frame = () => {
      shown += (target - shown) * 0.2;
      if (Math.abs(target - shown) < 0.1) shown = target;
      fill.style.width = shown + "%";
      raf = shown === target ? 0 : requestAnimationFrame(frame);
    };
    const set = (bytes, tot, finished = false) => {
      total = tot;
      if (!bytes && !finished) { started = 0; shown = target = 0; fill.style.width = "0%"; speed.textContent = ""; }
      else if (!started) started = performance.now();
      bar.classList.toggle("waiting", !bytes && !finished);
      target = tot ? Math.min(100, bytes / tot * 100) : 100;
      if (!raf) raf = requestAnimationFrame(frame);
      const now = performance.now();
      if (now - lastText < 150 && bytes < tot) return; // text at most ~7 times a second
      lastText = now;
      done.textContent = `${human(bytes)} of ${human(tot)}`;
      const secs = (now - started) / 1000;
      if (started && secs > 1 && bytes < tot) {
        const rate = bytes / secs;
        speed.textContent = `${human(rate)}/s, ${duration((tot - bytes) / rate)} left`;
      } else if (bytes >= tot) speed.textContent = "";
    };
    set.finish = () => new Promise((resolve) => { set(total, total, true); setTimeout(resolve, 700); });
    return set;
  };

  // A "link" is where file bytes travel: the WebRTC data channel (direct) or the
  // signaling WebSocket (relay through server memory). Same API for both.
  const makeLink = (kind, ch) => ({
    kind,
    json: (o) => ch.send(JSON.stringify(o)),
    bin: (data) => ch.send(data),
    drain: async () => {
      if (kind === "p2p") {
        if (ch.bufferedAmount > 8 * 1048576) await new Promise((r) => ch.addEventListener("bufferedamountlow", r, { once: true }));
      } else {
        while (ch.bufferedAmount > 2 * 1048576) await sleep(5);
      }
    },
  });

  // ---------- SEND ----------
  const sendForm = $("#send");
  if (sendForm) {
    const drop = $(".drop", sendForm), input = $("input[type=file]", sendForm), list = $(".files", sendForm);
    const message = $("textarea[name=message]", sendForm), formError = $(".alert.error", sendForm);
    const live = $("#send-live"), tabsBar = $(".tabs");
    const digits = $("#code-digits"), expiresEl = $("#code-expires"), linkInput = $("#code-link"), qr = $("#code-qr");
    const waitBox = $("#send-wait"), statusEl = $("#send-status"), xferBox = $("#send-xfer"), modeEl = $("#send-mode");
    const doneBox = $("#send-done"), errBox = $("#send-error"), errText = $("#send-error-text");
    const paint = progress(xferBox);
    let files = [];
    let ws = null, pc = null, cfg = null, state = "idle", running = false;
    let acked = 0, ackWaiters = [], timer = null, expiresAt = 0, iceQueue = [];
    let target = null; // nearby device we're sending to, if any

    const render = () => {
      list.innerHTML = "";
      files.forEach((f, i) => {
        const li = fileRow(f, true);
        $("button", li).onclick = () => { files.splice(i, 1); render(); };
        list.appendChild(li);
      });
    };
    const add = (incoming) => {
      for (const f of incoming) if (!files.some((x) => x.name === f.name && x.size === f.size)) files.push(f);
      render();
    };
    let pickFor = null; // a nearby device waiting for the file picker
    drop.addEventListener("click", () => { pickFor = null; input.click(); });
    drop.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), input.click()));
    input.addEventListener("change", () => {
      add(input.files); input.value = "";
      if (pickFor && files.length) sendTo(pickFor);
      pickFor = null;
    });
    input.addEventListener("cancel", () => (pickFor = null));

    // Files can be dropped anywhere on the page.
    const dropOverlay = $("#drop-overlay");
    let dragDepth = 0;
    const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
    const toSendTab = () => openTab("send");
    document.addEventListener("dragenter", (e) => {
      if (state !== "idle" || !hasFiles(e)) return;
      dragDepth++;
      show(dropOverlay);
    });
    document.addEventListener("dragleave", () => { if (dragDepth && --dragDepth === 0) show(dropOverlay, false); });
    document.addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
    document.addEventListener("drop", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth = 0;
      show(dropOverlay, false);
      if (state !== "idle") return;
      toSendTab();
      add(e.dataTransfer.files);
    });
    // Ctrl+V: a screenshot or copied files become attachments; text goes to the message.
    document.addEventListener("paste", (e) => {
      if (state !== "idle" || e.target.closest("input, textarea")) return;
      const pasted = e.clipboardData;
      if (pasted?.files.length) {
        e.preventDefault();
        toSendTab();
        add([...pasted.files].map((f, i) => (f.name && f.name !== "image.png") ? f
          : new File([f], `Pasted ${new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-")}${i ? "-" + i : ""}.${(f.type.split("/")[1] || "bin").replace("jpeg", "jpg")}`, { type: f.type })));
        toast("Added from clipboard");
      } else if (pasted?.getData("text")) {
        e.preventDefault();
        toSendTab();
        message.value = (message.value ? message.value + "\n" : "") + pasted.getData("text");
        message.focus();
      }
    });
    window.addEventListener("beforeunload", (e) => { if (!["idle", "done", "error"].includes(state)) e.preventDefault(); });

    // Opened from the share sheet: the service worker kept the files on this device.
    const fromShare = new URLSearchParams(location.search).has("shared");
    if (!fromShare && "caches" in window) caches.delete("sendall-share").catch(() => {}); // leftovers from a past share
    if (fromShare && "caches" in window) {
      history.replaceState(null, "", "/send");
      caches.open("sendall-share").then(async (cache) => {
        const got = [];
        const keys = (await cache.keys()).sort((a, b) => a.url.localeCompare(b.url, undefined, { numeric: true }));
        for (const req of keys) {
          const res = await cache.match(req);
          if (new URL(req.url).pathname === "/_share/text") message.value = await res.text();
          else got.push(new File([await res.blob()], decodeURIComponent(res.headers.get("X-Name") || "file"), { type: res.headers.get("Content-Type") || "" }));
        }
        add(got); // the cache stays until the next visit, so big files stay readable while sending
        if (got.length || message.value) toast("Ready to send");
      }).catch(() => {});
    }

    const total = () => files.reduce((a, f) => a + f.size, 0);
    const sig = (o) => ws?.readyState === 1 && ws.send(JSON.stringify(o));
    const view = (name) => {
      const picking = name === "pick";
      show(sendForm, picking);
      show(tabsBar, picking);
      show(live, !picking);
      show(waitBox, name === "wait");
      show(xferBox, name === "xfer");
      show(doneBox, name === "done");
      show(errBox, name === "error");
      show($(".code-ui", waitBox), !target);
      show($(".peer-ui", waitBox), !!target);
    };
    const status = (text) => (statusEl.textContent = text);

    const closePeer = () => { try { pc?.close(); } catch {} pc = null; iceQueue = []; };
    const stopRunning = () => { running = false; ackWaiters.splice(0).forEach((r) => r()); };
    const teardown = (next) => {
      state = next;
      stopRunning();
      clearInterval(timer);
      closePeer();
      const sock = ws; ws = null;
      try { sock?.close(); } catch {}
      keepAwake(false);
    };
    const fail = (text) => { teardown("error"); errText.textContent = text; view("error"); };

    const tick = () => {
      const left = expiresAt - Date.now();
      if (left <= 0 && state === "wait") return fail("Code expired.");
      const s = Math.max(0, Math.floor(left / 1000));
      expiresEl.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
    };

    const start = () => {
      state = "connecting";
      view("wait");
      digits.innerHTML = "";
      status("Getting a code…");
      const sock = (ws = new WebSocket(wsURL("/ws/send/")));
      sock.binaryType = "arraybuffer";
      sock.onmessage = (e) => typeof e.data === "string" && onSignal(JSON.parse(e.data));
      sock.onclose = () => { if (ws === sock && state !== "done") fail("Connection to SendAll lost."); };
    };

    const onSignal = (m) => {
      switch (m.t) {
        case "code": {
          cfg = m;
          state = "wait";
          expiresAt = Date.parse(m.expires);
          digits.innerHTML = [...m.code].map((d) => `<span>${d}</span>`).join("");
          const link = `${location.origin}/${m.code}/`;
          linkInput.value = link;
          qr.src = `/qr/${m.code}.svg`;
          $("#code-copy").dataset.copy = m.code;
          const share = $("#code-share");
          if (navigator.share) share.onclick = () => navigator.share({ url: link }).catch(() => {});
          else share.classList.add("hidden");
          status(target ? `Waiting for ${target.name} to accept…` : "Waiting for the receiver. Keep this page open.");
          clearInterval(timer); tick(); timer = setInterval(tick, 1000);
          sig({ t: "offer-info", files: files.length, size: total(), message: !!message.value.trim() });
          if (target) nearby.invite(target, {
            code: m.code, files: files.length, size: total(),
            first: files[0]?.name || "", message: !!message.value.trim(),
          });
          break;
        }
        case "peer":
          state = "peer";
          status(target ? `${target.name} accepted. Connecting…` : "Receiver connected…");
          sig({ t: "manifest", files: files.map((f) => ({ name: f.name, size: f.size, type: f.type })), message: message.value });
          break;
        case "accept":
          // show the progress screen right away; the bar runs "connecting" until bytes flow
          state = "xfer";
          view("xfer");
          modeEl.innerHTML = "";
          paint(0, total());
          connect();
          break;
        case "answer": pc?.setRemoteDescription(m.sdp).then(flushIce).catch(() => {}); break;
        case "ice": if (pc) pc.remoteDescription ? pc.addIceCandidate(m.c).catch(() => {}) : iceQueue.push(m.c); break;
        case "ack": onAck(m.n); break;
        case "complete":
          teardown("done");
          paint.finish().then(() => state === "done" && view("done")); // let the full bar be seen
          break;
        case "peer-left":
          stopRunning();
          closePeer();
          keepAwake(false);
          target = null; // fall back to the code so anyone can still join
          if (Date.now() < expiresAt) { state = "wait"; view("wait"); status("Receiver left. Waiting for the receiver…"); }
          else fail("Receiver left and the code expired.");
          break;
      }
    };
    const flushIce = () => { iceQueue.splice(0).forEach((c) => pc?.addIceCandidate(c).catch(() => {})); };
    const onAck = (n) => {
      acked = n;
      paint(n, total());
      ackWaiters.splice(0).forEach((r) => r());
    };

    // Try a direct connection; fall back to the relay if it can't open in time.
    const connect = async () => {
      status("Connecting…");
      closePeer();
      let peer;
      try { peer = pc = new RTCPeerConnection({ iceServers: cfg.ice }); }
      catch {
        if (!cfg.relay) return fail("This browser can't connect directly.");
        sig({ t: "mode", mode: "relay" });
        return run(makeLink("relay", ws));
      }
      const dc = peer.createDataChannel("sendall", { ordered: true });
      dc.binaryType = "arraybuffer";
      dc.bufferedAmountLowThreshold = 1048576;
      let decided = false;
      const useRelay = () => {
        if (decided || pc !== peer) return;
        decided = true;
        if (!cfg.relay) return fail("Couldn't connect to the receiver directly.");
        closePeer();
        sig({ t: "mode", mode: "relay" });
        run(makeLink("relay", ws));
      };
      // A direct link that works opens in about a second (same Wi-Fi) to two or three
      // (across networks). Past that it's usually blocked (mobile data, strict routers),
      // so don't keep the receiver staring at "Connecting…".
      const fallback = setTimeout(useRelay, 4000);
      peer.onicecandidate = (e) => e.candidate && sig({ t: "ice", c: e.candidate });
      peer.onconnectionstatechange = () => peer.connectionState === "failed" && useRelay();
      dc.onopen = () => {
        if (decided) return;
        decided = true;
        clearTimeout(fallback);
        sig({ t: "mode", mode: "p2p" });
        run(makeLink("p2p", dc));
      };
      dc.onmessage = (e) => {
        if (typeof e.data !== "string") return;
        const m = JSON.parse(e.data);
        if (m.t === "ack") onAck(m.n);
      };
      // If the receiver closed their page, "peer-left" follows in a moment and puts the
      // code back to waiting; only a channel that drops on its own is an error.
      dc.onclose = () => setTimeout(() => { if (running && pc === peer) fail("Connection to the receiver lost."); }, 2000);
      try {
        await peer.setLocalDescription(await peer.createOffer());
        sig({ t: "offer", sdp: peer.localDescription });
      } catch { useRelay(); }
    };

    const run = async (link) => {
      running = true;
      state = "xfer";
      acked = 0;
      view("xfer");
      modeEl.innerHTML = link.kind === "p2p" ? `${icon("zap", 14)} Direct` : `${icon("server", 14)} Relay`;
      keepAwake(true);
      paint(0, total());
      // Bigger messages = fewer round trips; browsers that support it allow 256 KB.
      const maxMsg = link.kind === "p2p" ? (pc?.sctp?.maxMessageSize || 65536) : 65536;
      const chunk = Math.min(maxMsg >= 262144 ? 262144 : 65536, maxMsg);
      const windowSize = (link.kind === "p2p" ? 32 : 4) * 1048576;
      let sent = 0;
      try {
        for (let i = 0; i < files.length; i++) {
          const f = files[i];
          link.json({ t: "file", i });
          for (let off = 0; off < f.size; off += 2 * 1048576) {
            const buf = new Uint8Array(await f.slice(off, off + 2 * 1048576).arrayBuffer());
            for (let p = 0; p < buf.length; p += chunk) {
              while (running && sent - acked > windowSize) await new Promise((r) => ackWaiters.push(r));
              if (!running) return;
              await link.drain();
              const part = buf.subarray(p, p + chunk);
              link.bin(part);
              sent += part.length;
            }
          }
          if (!running) return;
          link.json({ t: "eof", i });
        }
        link.json({ t: "end" });
        running = false; // everything is sent; the channel may close before "complete" arrives
      } catch {
        if (running) fail("Transfer failed.");
      }
    };

    sendForm.addEventListener("submit", (e) => {
      e.preventDefault();
      show(formError, false);
      if (!files.length && !message.value.trim()) {
        formError.textContent = "Add a file or a message.";
        return show(formError);
      }
      target = null;
      start();
    });
    const backToPick = () => {
      if (target && state === "wait") nearby.cancel(target);
      target = null;
      teardown("idle");
      view("pick");
    };
    $("#send-cancel").addEventListener("click", backToPick);
    $("#send-retry").addEventListener("click", () => { target = null; start(); });
    $("#send-back").addEventListener("click", backToPick);
    $("#send-again").addEventListener("click", () => {
      files = []; message.value = ""; render();
      backToPick();
    });

    // ---------- NEARBY ----------
    // Devices on the same network see each other. Tapping one sends it an
    // invite with a fresh code; accepting opens the normal receive page.
    const deviceType = (() => {
      const ua = navigator.userAgent;
      if (/iPad|Tablet/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) || (/Android/.test(ua) && !/Mobile/.test(ua))) return "tablet";
      if (/Mobi|Android|iPhone/i.test(ua)) return "phone";
      return "laptop";
    })();
    const deviceIcon = (d) => ({ phone: "smartphone", tablet: "tablet", laptop: "laptop" }[d] || "laptop");
    const box = $("#nearby"), listEl = $("#nearby-list"), emptyEl = $("#nearby-empty"), meEl = $("#nearby-me");
    const inviteEl = $("#invite");
    const peers = new Map();
    let nws = null, retry = 0, me = null, incoming = null, paused = false;
    // Same key in every tab of this browser, so a device shows up once.
    const deviceKey = localStorage.getItem("sendall-device") || (() => {
      const k = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
      localStorage.setItem("sendall-device", k);
      return k;
    })();

    const paintPeers = () => {
      listEl.innerHTML = "";
      [...peers.values()].sort((a, b) => a.name.localeCompare(b.name)).forEach((p) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "device";
        b.innerHTML = `<span class="avatar">${icon(deviceIcon(p.device), 22)}</span><span></span>`;
        b.lastChild.textContent = p.name;
        b.onclick = () => {
          if (state !== "idle") return;
          if (files.length || message.value.trim()) sendTo(p);
          else { pickFor = p; input.click(); }
        };
        listEl.appendChild(b);
      });
      show(emptyEl, !peers.size);
      box.classList.toggle("found", peers.size > 0);
    };

    const nsend = (o) => nws?.readyState === 1 && nws.send(JSON.stringify(o));
    const connectNearby = () => {
      if (nws || paused) return;
      const sock = (nws = new WebSocket(wsURL("/ws/nearby/")));
      sock.onopen = () => {
        retry = 0;
        box.classList.remove("off");
        nsend({ t: "hello", name: localStorage.getItem("sendall-name") || "", device: deviceType, key: deviceKey });
      };
      sock.onmessage = (e) => {
        const m = JSON.parse(e.data);
        if (m.t === "me") {
          me = m;
          localStorage.setItem("sendall-name", m.name);
          meEl.innerHTML = "You're <b></b>";
          $("b", meEl).textContent = m.name;
        } else if (m.t === "join") { peers.set(m.peer.id, m.peer); paintPeers(); }
        else if (m.t === "leave") {
          if (incoming?.from === m.id) closeInvite(); // the sender went away, the code is gone
          peers.delete(m.id); paintPeers();
        }
        else if (m.t === "msg") onNearby(m.from, m.msg);
        else if (m.t === "replaced") paused = true; // another tab of this device took over
      };
      sock.onclose = () => {
        if (nws !== sock) return;
        nws = null;
        peers.clear();
        paintPeers();
        box.classList.add("off");
        if (!paused) setTimeout(connectNearby, Math.min(30000, 1000 * 2 ** retry++));
      };
    };
    // Coming back to this tab makes it the device's presence again.
    const resume = () => { if (!document.hidden && !nws) { paused = false; retry = 0; connectNearby(); } };
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("pageshow", resume);

    const closeInvite = () => { incoming = null; show(inviteEl, false); };
    const onNearby = (from, msg) => {
      const peer = peers.get(from);
      if (!peer) return;
      if (msg.t === "invite") {
        if (state !== "idle" || incoming || !/^\d{6}$/.test(msg.code)) {
          return nsend({ t: "to", id: from, msg: { t: "decline", busy: true } });
        }
        incoming = { from, code: msg.code };
        $("#invite-avatar").innerHTML = icon(deviceIcon(peer.device), 28);
        $("#invite-title").textContent = `${peer.name} wants to send you`;
        const count = Math.max(0, parseInt(msg.files, 10) || 0), first = String(msg.first || "a file");
        const what = count
          ? (count > 1 ? `${first} and ${count - 1} more` : first) + `, ${human(Number(msg.size) || 0)}`
          : "A message";
        $("#invite-what").textContent = what + (count && msg.message ? ", with a message" : "");
        show(inviteEl);
        $("#invite-accept").focus();
      } else if (msg.t === "cancel" && incoming?.from === from) {
        closeInvite();
        toast(`${peer.name} cancelled`);
      } else if (msg.t === "decline" && target?.id === from && state === "wait") {
        toast(msg.busy ? `${peer.name} is busy` : `${peer.name} declined`);
        target = null;
        teardown("idle");
        view("pick");
      }
    };
    $("#invite-accept").addEventListener("click", () => {
      if (!incoming) return;
      location.href = `/${incoming.code}/?go=1`;
    });
    $("#invite-decline").addEventListener("click", () => {
      if (incoming) nsend({ t: "to", id: incoming.from, msg: { t: "decline" } });
      closeInvite();
    });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && incoming) $("#invite-decline").click(); });

    const nearby = {
      invite: (p, info) => nsend({ t: "to", id: p.id, msg: { t: "invite", ...info } }),
      cancel: (p) => nsend({ t: "to", id: p.id, msg: { t: "cancel" } }),
    };
    function sendTo(p) {
      show(formError, false);
      target = p;
      $("#send-peer-avatar").innerHTML = icon(deviceIcon(p.device), 28);
      $("#send-peer-name").textContent = p.name;
      start();
    }
    connectNearby();
  }

  // ---------- RECEIVE ----------
  const recv = $("#recv");
  if (recv) {
    const code = recv.dataset.code;
    const statusEl = $("#recv-status"), listBox = $("#recv-list"), list = $(".files", listBox);
    const msgBox = $("#recv-message"), msgText = $("#recv-message-text"), getBtn = $("#recv-get");
    const totalEl = $("#recv-total"), xferBox = $("#recv-xfer"), modeEl = $("#recv-mode");
    const doneBox = $("#recv-done"), errBox = $("#recv-error"), errText = $("#recv-error-text");
    const paint = progress(xferBox);
    // Arrived from an accepted nearby invite: start as soon as the file list is in.
    const autoStart = new URLSearchParams(location.search).has("go");
    if (autoStart) history.replaceState(null, "", location.pathname);

    let ws, pc, cfg, manifest = null, state = "connecting", iceQueue = [];
    let sink = null, sinks = [], received = 0, lastAck = 0, queue = Promise.resolve(), ping = null;
    const totalBytes = () => manifest.files.reduce((a, f) => a + f.size, 0);
    const sig = (o) => ws?.readyState === 1 && ws.send(JSON.stringify(o));
    const status = (t) => (statusEl.textContent = t);
    const view = (name) => {
      show(listBox, name === "list" || name === "xfer");
      show(getBtn, name === "list");
      show(xferBox, name === "xfer");
      show(doneBox, name === "done");
      show(errBox, name === "error");
      show(statusEl, name === "status" || name === "xfer");
    };
    const end = (next) => {
      state = next;
      clearInterval(ping);
      try { pc?.close(); } catch {}
      keepAwake(false);
      const sock = ws; ws = null;
      try { sock?.close(); } catch {}
    };
    const fail = (text) => {
      if (state === "done" || state === "error") return;
      sinks.forEach((s) => s.abort());
      end("error");
      errText.textContent = text;
      view("error");
    };
    window.addEventListener("beforeunload", (e) => { if (state === "xfer") e.preventDefault(); });

    const openSink = async (meta) => {
      if (swReg?.active) {
        const id = Math.random().toString(36).slice(2) + Date.now().toString(36);
        const ch = new MessageChannel();
        const ready = new Promise((resolve) => {
          ch.port1.onmessage = (e) => {
            if (e.data?.t === "ready") resolve();
            if (e.data?.t === "cancelled") fail("Download cancelled.");
          };
        });
        swReg.active.postMessage({ t: "download", id, name: meta.name, size: meta.size }, [ch.port2]);
        await ready;
        const frame = document.createElement("iframe");
        frame.hidden = true;
        frame.src = "/_dl/" + id;
        document.body.appendChild(frame);
        return {
          write: (buf) => ch.port1.postMessage(buf, [buf]),
          close: () => { ch.port1.postMessage("end"); setTimeout(() => frame.remove(), 60000); },
          abort: () => ch.port1.postMessage("abort"),
        };
      }
      const parts = [];
      return {
        write: (buf) => parts.push(buf),
        close: () => {
          const url = URL.createObjectURL(new Blob(parts, { type: meta.type || "application/octet-stream" }));
          const a = Object.assign(document.createElement("a"), { href: url, download: meta.name });
          document.body.appendChild(a); a.click(); a.remove();
          parts.length = 0;
          setTimeout(() => URL.revokeObjectURL(url), 60000);
        },
        abort: () => (parts.length = 0),
      };
    };

    // File data can arrive over the data channel or the relay; replies go back the same way.
    // Everything is handled synchronously except opening a file; while that's pending,
    // later items wait in a queue so order is kept.
    let waiting = 0;
    const handle = async (item, reply) => {
      if (state !== "xfer") return;
      if (item instanceof ArrayBuffer) {
        const n = item.byteLength;
        sink.write(item);
        received += n;
        paint(received, totalBytes()); // cheap: the bar moves once per frame, text is throttled
        if (received - lastAck >= 512 * 1024) { lastAck = received; reply.json({ t: "ack", n: received }); }
      } else if (item.t === "file") {
        status("");
        sink = await openSink(manifest.files[item.i]);
        sinks.push(sink);
      } else if (item.t === "eof") {
        sink.close();
        sink = null;
        lastAck = received;
        reply.json({ t: "ack", n: received });
        paint(received, totalBytes());
      } else if (item.t === "end") {
        sinks = [];
        sig({ t: "complete" });
        state = "done";
        status("");
        paint.finish().then(() => view("done")); // let the full bar be seen
        setTimeout(() => end("done"), 1000); // let "complete" reach the sender first
      }
    };
    const onData = (item, reply) => {
      const opensFile = !(item instanceof ArrayBuffer) && item.t === "file";
      if (!waiting && !opensFile) {
        handle(item, reply).catch(() => fail("Couldn't save the file."));
        return;
      }
      waiting++;
      queue = queue.then(() => handle(item, reply)).catch(() => fail("Couldn't save the file."))
        .finally(() => waiting--);
    };

    const onOffer = async (m) => {
      try { pc?.close(); } catch {}
      const peer = (pc = new RTCPeerConnection({ iceServers: cfg.ice }));
      peer.onicecandidate = (e) => e.candidate && sig({ t: "ice", c: e.candidate });
      peer.ondatachannel = (e) => {
        const dc = e.channel;
        dc.binaryType = "arraybuffer";
        const reply = makeLink("p2p", dc);
        dc.onmessage = (ev) => onData(typeof ev.data === "string" ? JSON.parse(ev.data) : ev.data, reply);
      };
      await peer.setRemoteDescription(m.sdp);
      iceQueue.splice(0).forEach((c) => peer.addIceCandidate(c).catch(() => {}));
      await peer.setLocalDescription(await peer.createAnswer());
      sig({ t: "answer", sdp: peer.localDescription });
    };

    const showManifest = (m) => {
      manifest = m;
      if (m.message) { msgText.textContent = m.message; show(msgBox); }
      if (!m.files.length) {
        sig({ t: "complete" });
        end("done");
        view("done");
        return;
      }
      list.innerHTML = "";
      m.files.forEach((f) => list.appendChild(fileRow(f, false)));
      totalEl.textContent = `${m.files.length} file${m.files.length > 1 ? "s" : ""}, ${human(totalBytes())}`;
      state = "list";
      view("list");
      if (autoStart) Promise.race([swReady, sleep(3000)]).then(() => state === "list" && getBtn.click());
    };

    ws = new WebSocket(wsURL(`/ws/receive/${code}/`));
    ws.binaryType = "arraybuffer";
    const relay = makeLink("relay", ws);
    ws.onmessage = (e) => {
      if (typeof e.data !== "string") return onData(e.data, relay);
      const m = JSON.parse(e.data);
      switch (m.t) {
        case "error": fail(m.error); break;
        case "joined": cfg = m; status("Connected. Waiting for the sender…"); break;
        case "manifest": showManifest(m); break;
        case "offer": onOffer(m).catch(() => {}); break;
        case "ice": if (pc?.remoteDescription) pc.addIceCandidate(m.c).catch(() => {}); else iceQueue.push(m.c); break;
        case "mode":
          modeEl.innerHTML = m.mode === "p2p" ? `${icon("zap", 14)} Direct` : `${icon("server", 14)} Relay`;
          if (m.mode === "relay") { try { pc?.close(); } catch {} }
          break;
        case "sender-left": fail("The sender closed the page. Transfer cancelled."); break;
        case "file": case "eof": case "end": onData(m, relay); break;
      }
    };
    ws.onclose = () => { if (ws) fail(state === "connecting" ? "Couldn't connect." : "Connection lost."); };

    getBtn.addEventListener("click", () => {
      state = "xfer";
      received = 0; lastAck = 0;
      view("xfer");
      status("Connecting…");
      paint(0, totalBytes());
      keepAwake(true);
      if (swReg) ping = setInterval(() => fetch("/_dl/ping").catch(() => {}), 10000);
      sig({ t: "accept" });
    });
  }
})();
