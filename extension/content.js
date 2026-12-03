// Injected by background.js into every frame of the tab being translated (nowhere else).
// Frames that contain a <video> show the English captions and obey pause/play requests from
// the translator; any frame reports seeks so queued speech is dropped.
(() => {
  if (window.__liveTranslator) return;
  window.__liveTranslator = true;

  const videos = () => [...document.querySelectorAll('video')];
  const hookVideo = (v) => {
    if (v.__ltHooked) return;
    v.__ltHooked = true;
    v.addEventListener('seeking', () => chrome.runtime.sendMessage({ type: 'seeked' }).catch(() => {}));
  };
  const hookAll = () => videos().forEach(hookVideo);
  hookAll();
  new MutationObserver(hookAll).observe(document.documentElement, { childList: true, subtree: true });

  let box = null;
  let hideTimer = null;
  function caption(text, duration, system) {
    const v = videos().find((x) => x.offsetWidth > 0);
    if (!v && !(window === top && system)) return;
    if (!box) {
      box = document.createElement('div');
      box.style.cssText = [
        'position:fixed', 'left:50%', 'bottom:8%', 'transform:translateX(-50%)', 'max-width:80%',
        'z-index:2147483647', 'pointer-events:none', 'padding:6px 12px', 'border-radius:6px',
        'background:rgba(0,0,0,.72)', 'color:#fff', 'font:600 20px/1.35 system-ui,sans-serif',
        'text-align:center', 'text-shadow:0 1px 2px #000', 'transition:opacity .2s',
      ].join(';');
    }
    const host = document.fullscreenElement && document.fullscreenElement.tagName !== 'VIDEO'
      ? document.fullscreenElement : document.body;
    if (box.parentNode !== host) host.appendChild(box);
    box.textContent = text;
    box.style.opacity = '1';
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => { box.style.opacity = '0'; }, Math.max(2500, (duration || 0) * 1000 + 800));
  }

  // Delayed picture: the real <video> keeps playing (its audio feeds the translator) but is
  // hidden; a canvas on top shows each frame `delay` seconds later, so the picture lines up
  // with the English, which arrives ~2 s after the Chinese. With `auto`, the delay follows the
  // measured lag of the English (median of the last pieces), drifting at most 5 % of real
  // time, so the picture just plays at 0.95-1.05x for a while.
  let view = null;
  function setDelay(sec, auto, screen) {
    sec = Math.max(0, Number(sec) || 0);
    if (!sec) { view?.stop(); view = null; return; }
    if (view) {
      if (!auto || !view.auto) view.delay = view.target = sec * 1000;
      view.auto = !!auto;
      view.screen = !!screen;
      return;
    }
    const v = videos().filter((x) => x.offsetWidth > 0).sort((a, b) => b.offsetWidth - a.offsetWidth)[0];
    if (v) { view = delayedView(v, sec * 1000); view.auto = !!auto; view.screen = !!screen; }
  }

  // On-screen text: 32x18 grey thumbnails tell whether the picture changed.
  const thumbCtx = new OffscreenCanvas(32, 18).getContext('2d', { willReadFrequently: true });
  function thumbnail(bmp) {
    thumbCtx.drawImage(bmp, 0, 0, 32, 18);
    const d = thumbCtx.getImageData(0, 0, 32, 18).data;
    const out = new Uint8Array(576);
    for (let i = 0; i < 576; i++) out[i] = (d[i * 4] * 3 + d[i * 4 + 1] * 6 + d[i * 4 + 2]) / 10;
    return out;
  }
  function changed(a, b) { // share of thumbnail cells that changed clearly
    let n = 0;
    for (let i = 0; i < 576; i++) if (Math.abs(a[i] - b[i]) > 16) n++;
    return n / 576;
  }
  // Background colour behind a text box (median of its border pixels), and a readable text colour.
  const sampleCtx = new OffscreenCanvas(24, 6).getContext('2d', { willReadFrequently: true });
  function boxColors(bmp, [x, y, w, h]) {
    const W = bmp.width, H = bmp.height;
    const px = Math.max(0, x * W - 4), py = Math.max(0, y * H - 3);
    sampleCtx.drawImage(bmp, px, py, Math.min(W - px, w * W + 8), Math.min(H - py, h * H + 6), 0, 0, 24, 6);
    const d = sampleCtx.getImageData(0, 0, 24, 6).data;
    const edge = [];
    for (let i = 0; i < 24 * 6; i++) {
      const cx = i % 24, cy = Math.floor(i / 24);
      if (cy === 0 || cy === 5 || cx === 0 || cx === 23) edge.push([d[i * 4], d[i * 4 + 1], d[i * 4 + 2]]);
    }
    edge.sort((a, b) => (a[0] + a[1] + a[2]) - (b[0] + b[1] + b[2]));
    const [r, gr, b] = edge[Math.floor(edge.length / 2)];
    const lum = 0.3 * r + 0.59 * gr + 0.11 * b;
    return { bg: `rgb(${r},${gr},${b})`, fg: lum > 140 ? '#111' : '#f4f4f4' };
  }
  async function toBase64(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }

  function delayedView(video, delayMs) {
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'position:absolute;pointer-events:none;background:#000;margin:0;padding:0;border:0';
    video.after(canvas);
    const g = canvas.getContext('2d');
    const frames = []; // {t, bmp}, oldest first
    let shown = null;
    let running = true;
    let rvfc = 0;
    let raf = 0;
    const prevOpacity = video.style.opacity;
    video.style.opacity = '0';

    const capture = async () => {
      if (!running) return;
      rvfc = video.requestVideoFrameCallback(capture);
      if (!video.videoWidth) return;
      const w = Math.min(1280, video.videoWidth);
      const h = Math.round(w * video.videoHeight / video.videoWidth);
      try {
        const bmp = await createImageBitmap(video, { resizeWidth: w, resizeHeight: h, resizeQuality: 'medium' });
        if (!running) { bmp.close(); return; }
        const frame = { t: performance.now(), bmp, thumb: thumbnail(bmp) };
        frames.push(frame);
        if (api.screen) maybeReadScreen(frame);
      } catch {}
    };
    const clear = () => { while (frames.length) { const f = frames.shift(); if (f !== shown) f.bmp.close(); } };

    // On-screen text. About once a second, if the picture changed since the last read, the
    // full-resolution frame goes to the server, which reads the Chinese (Apple Vision) and
    // returns English boxes. The picture shown is seconds behind, so the boxes are usually
    // ready before their frame appears. A result applies to later frames as long as they
    // still look like the frame it was read from.
    const results = []; // {t, thumb, items: [{box, en, bg, fg}]}, oldest first
    let pending = null; // {id, t, thumb, full}
    let lastRead = 0;
    let lastThumb = null;
    let nextId = 1;
    async function maybeReadScreen(frame) {
      if (pending || frame.t - lastRead < 1000) return;
      if (lastThumb && changed(frame.thumb, lastThumb) < 0.005) return;
      lastRead = frame.t;
      lastThumb = frame.thumb;
      const id = nextId++;
      pending = { id, t: frame.t, thumb: frame.thumb, full: null };
      try {
        const full = await createImageBitmap(video);
        pending.full = full;
        const oc = new OffscreenCanvas(full.width, full.height);
        oc.getContext('2d').drawImage(full, 0, 0);
        const jpeg = await toBase64(await oc.convertToBlob({ type: 'image/jpeg', quality: 0.85 }));
        chrome.runtime.sendMessage({ type: 'frame', id, jpeg }).catch(() => {});
        setTimeout(() => { if (pending?.id === id) { pending.full?.close(); pending = null; } }, 8000);
      } catch { pending?.full?.close(); pending = null; }
    }
    function onScreen(msg) {
      if (!pending || msg.id !== pending.id) return;
      const { t, thumb, full } = pending;
      pending = null;
      const items = (msg.items || []).map((it) => ({ ...it, ...boxColors(full, it.box) }));
      full.close();
      results.push({ t, thumb, items });
      while (results.length > 30) results.shift();
      shown = null; // redraw with the boxes
    }
    function drawScreenText(frame, dx, dy, dw, dh) {
      let r = null;
      for (const x of results) if (x.t <= frame.t) r = x;
      if (!r || !r.items.length || changed(frame.thumb, r.thumb) > 0.08) return;
      g.textBaseline = 'middle';
      for (const it of r.items) {
        const bx = dx + it.box[0] * dw, by = dy + it.box[1] * dh, bw = it.box[2] * dw, bh = it.box[3] * dh;
        let fs = bh * 0.8;
        g.font = `600 ${fs}px system-ui, -apple-system, sans-serif`;
        let tw = g.measureText(it.en).width;
        if (tw > bw * 1.05) {
          fs = Math.max(bh * 0.5, fs * bw / tw);
          g.font = `600 ${fs}px system-ui, -apple-system, sans-serif`;
          tw = g.measureText(it.en).width;
        }
        g.fillStyle = it.bg;
        g.fillRect(bx - 3, by - 2, Math.max(bw, tw) + 6, bh + 4);
        g.fillStyle = it.fg;
        g.fillText(it.en, bx, by + bh / 2);
      }
    }
    const onSeek = () => { clear(); results.length = 0; lastThumb = null; };
    video.addEventListener('seeking', onSeek);

    const render = () => {
      if (!running) return;
      raf = requestAnimationFrame(render);
      // Follow the video element's box.
      const box = [video.offsetLeft, video.offsetTop, video.offsetWidth, video.offsetHeight];
      if (canvas.dataset.box !== box.join()) {
        canvas.dataset.box = box.join();
        Object.assign(canvas.style, { left: box[0] + 'px', top: box[1] + 'px', width: box[2] + 'px', height: box[3] + 'px' });
        canvas.width = Math.round(box[2] * devicePixelRatio);
        canvas.height = Math.round(box[3] * devicePixelRatio);
        shown = null;
      }
      // Drift toward the target delay while the video plays (max 50 ms per second).
      const now = performance.now();
      const dt = Math.min(now - (lastRender || now), 100);
      lastRender = now;
      if (api.auto && !video.paused && api.target !== api.delay) {
        const step = 0.05 * dt;
        api.delay += Math.max(-step, Math.min(step, api.target - api.delay));
        if (Math.abs(api.delay - reported) > 200 || (api.delay === api.target && reported !== api.delay)) {
          reported = api.delay;
          chrome.runtime.sendMessage({ type: 'pictureDelay', sec: Math.round(api.delay / 100) / 10 }).catch(() => {});
        }
      }
      // Newest frame that is at least `delay` old; right after a seek, hold the first one.
      const due = now - api.delay;
      let i = -1;
      while (i + 1 < frames.length && frames[i + 1].t <= due) i++;
      const frame = i >= 0 ? frames[i] : frames[0];
      for (let k = 0; k < i; k++) frames.shift().bmp.close();
      if (!frame || frame === shown) return;
      const { width: cw, height: ch } = canvas;
      const s = Math.min(cw / frame.bmp.width, ch / frame.bmp.height); // object-fit: contain
      const dw = frame.bmp.width * s, dh = frame.bmp.height * s;
      g.fillStyle = '#000';
      g.fillRect(0, 0, cw, ch);
      g.drawImage(frame.bmp, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
      if (api.screen) drawScreenText(frame, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
      shown = frame;
    };

    let lastRender = 0;
    let reported = delayMs;
    const samples = [];
    const api = {
      delay: delayMs,
      target: delayMs,
      auto: false,
      screen: false,
      video,
      onScreen,
      addSample(sec) {
        samples.push(sec * 1000);
        if (samples.length > 8) samples.shift();
        const sorted = [...samples].sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)];
        api.target = Math.max(1500, Math.min(10000, median));
      },
      stop() {
        running = false;
        video.cancelVideoFrameCallback(rvfc);
        cancelAnimationFrame(raf);
        video.removeEventListener('seeking', onSeek);
        clear();
        shown?.bmp.close();
        pending?.full?.close();
        canvas.remove();
        video.style.opacity = prevOpacity;
      },
    };
    rvfc = video.requestVideoFrameCallback(capture);
    raf = requestAnimationFrame(render);
    return api;
  }

  // ---- Subtitle mode -------------------------------------------------------------------
  // Many course players load professional English subtitles (an .srt or .vtt file).
  // When the option is on and this frame's player loaded English subtitles, those are
  // spoken instead of translating the teacher live: each sentence is synthesized ahead of
  // time and played when the picture reaches its timestamp. Lessons without subtitles fall
  // back to live translation.
  const SUB_URL = /\/subtitle\/.+\.(srt|vtt)(\?|$)/i;
  let settings = null; // last {sec, auto, screen, subs} from the extension; null = not translating
  let subs = []; // sentences {id, start, end, text, requested, played}
  let subsFile = 0;
  let subsTimer = 0;

  function parseSubs(txt) {
    const t = (h, m, s, ms) => (Number(h || 0) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000);
    const cues = [];
    for (const block of txt.replace(/\r/g, '').split(/\n\s*\n/)) {
      const m = block.match(/(?:(\d+):)?(\d+):(\d+)[,.](\d+)\s*-->\s*(?:(\d+):)?(\d+):(\d+)[,.](\d+)/);
      if (!m) continue;
      const text = block.slice(block.indexOf(m[0]) + m[0].length).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      if (text) cues.push({ start: t(m[1], m[2], m[3], m[4]), end: t(m[5], m[6], m[7], m[8]), text });
    }
    return cues;
  }
  // Subtitle lines are often half sentences; join them so the voice reads whole sentences.
  function sentences(cues) {
    const out = [];
    let cur = null;
    for (const c of cues) {
      if (cur && (c.start - cur.end > 1.0 || cur.end - cur.start > 12 || /[.!?…]["')\]]?$/.test(cur.text))) {
        out.push(cur);
        cur = null;
      }
      if (!cur) cur = { id: `${subsFile}:${out.length + 1}`, start: c.start, end: c.end, text: c.text };
      else { cur.end = c.end; cur.text += ' ' + c.text; }
    }
    if (cur) out.push(cur);
    return out;
  }
  async function loadSubtitles(url) {
    try {
      const cues = parseSubs(await (await fetch(url)).text());
      const all = cues.map((c) => c.text).join(' ');
      const latin = (all.match(/[A-Za-z]/g) || []).length / Math.max(1, all.replace(/\s/g, '').length);
      if (cues.length < 3 || latin < 0.6) return; // not English
      subsFile++;
      subs = sentences(cues);
      applyMode();
    } catch {}
  }
  (function watchSubtitles() {
    try { performance.setResourceTimingBufferSize(5000); } catch {}
    const seen = new Set();
    const check = (name) => { if (SUB_URL.test(name) && !seen.has(name)) { seen.add(name); loadSubtitles(name); } };
    try {
      new PerformanceObserver((list) => list.getEntries().forEach((e) => check(e.name)))
        .observe({ type: 'resource', buffered: true });
    } catch {}
  })();

  const mainVideo = () => videos().filter((x) => x.offsetWidth > 0).sort((a, b) => b.offsetWidth - a.offsetWidth)[0];
  const subsActive = () => !!(settings?.subs && subs.length && mainVideo());

  // Picture and speech mode for the current settings and subtitles.
  function applyMode() {
    if (!settings) return;
    const active = subsActive();
    if (active) {
      // The subtitles are timed to the video, so the picture only waits for on-screen text.
      if (settings.screen) setDelay(1.5, false, true); else setDelay(0);
      if (!subsTimer) subsTimer = setInterval(subsTick, 100);
    } else {
      setDelay(settings.sec, settings.auto, settings.screen);
      clearInterval(subsTimer); subsTimer = 0;
    }
    if (videos().length) {
      chrome.runtime.sendMessage({ type: 'subsMode', active, count: active ? subs.length : 0 }).catch(() => {});
    }
  }

  function subsTick() {
    const v = view?.video || mainVideo();
    if (!v || !subsActive()) return;
    const shownTime = v.currentTime - (view ? view.delay / 1000 : 0); // media time on screen
    for (const s of subs) { // synthesize the next 20 s ahead
      if (s.start > v.currentTime + 20) break;
      if (!s.requested && s.end > shownTime) {
        s.requested = true;
        chrome.runtime.sendMessage({ type: 'speak', id: s.id, text: s.text, dur: s.end - s.start }).catch(() => {});
      }
    }
    if (v.paused) return;
    for (const s of subs) {
      if (s.start > shownTime) break;
      if (s.played) continue;
      s.played = true;
      if (shownTime < s.start + 1.0) chrome.runtime.sendMessage({ type: 'playCue', id: s.id }).catch(() => {});
    }
  }
  // After a seek, sentences before the new position count as played, later ones as not.
  document.addEventListener('seeked', (e) => {
    if (!(e.target instanceof HTMLVideoElement) || !subs.length) return;
    const shownTime = e.target.currentTime - (view ? view.delay / 1000 : 0);
    for (const s of subs) s.played = s.start + 1.0 < shownTime;
  }, true);

  function onMessage(msg) {
    if (!msg?.lt) return;
    if (msg.type === 'videoDelay') {
      settings = { sec: msg.sec, auto: msg.auto, screen: msg.screen, subs: msg.subs };
      applyMode();
    }
    else if (msg.type === 'screen') view?.onScreen(msg);
    else if (msg.type === 'syncSample') { if (view?.auto) view.addSample(msg.sec); }
    if (msg.type === 'caption') caption(msg.text, msg.duration, msg.system);
    else if (msg.type === 'control' && msg.action === 'pause') {
      for (const v of videos()) if (!v.paused) { v.__ltAutoPaused = true; v.pause(); }
    } else if (msg.type === 'control' && msg.action === 'play') {
      for (const v of videos()) if (v.__ltAutoPaused) { v.__ltAutoPaused = false; v.play().catch(() => {}); }
    } else if (msg.type === 'stopped') {
      for (const v of videos()) if (v.__ltAutoPaused) { v.__ltAutoPaused = false; v.play().catch(() => {}); }
      box?.remove();
      settings = null;
      clearInterval(subsTimer); subsTimer = 0;
      for (const s of subs) s.requested = s.played = false;
      setDelay(0);
    }
  }
  chrome.runtime.onMessage.addListener(onMessage);
  // Injected after the start (a new page or iframe in the translated tab): fetch the settings.
  chrome.runtime.sendMessage({ type: 'hello' }).then(onMessage).catch(() => {});
})();
