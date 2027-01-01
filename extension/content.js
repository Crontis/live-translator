// Injected by background.js into every frame of the tab being translated (nowhere else).
// Frames that contain a <video> show the English captions and obey pause/play requests from
// the translator. Live mode: shows the picture late and reports seeks, so queued speech is
// dropped. Subtitles mode: finds the English subtitles of the video and reports them together
// with the playback position; the offscreen document speaks them on time.
(() => {
  if (window.__liveTranslator) return;
  window.__liveTranslator = true;

  const videos = () => [...document.querySelectorAll('video')];
  const hookVideo = (v) => {
    if (v.__ltHooked) return;
    v.__ltHooked = true;
    v.addEventListener('seeking', () => {
      if (settings?.mode === 'live') chrome.runtime.sendMessage({ type: 'seeked' }).catch(() => {});
    });
  };
  // Started by hand while the extension had it paused: from now on it is the user's again.
  document.addEventListener('play', (e) => { e.target.__ltAutoPaused = false; }, true);
  const hookAll = () => videos().forEach(hookVideo);
  hookAll();
  new MutationObserver(hookAll).observe(document.documentElement, { childList: true, subtree: true });

  let box = null;
  let hideTimer = null;
  function caption(text, duration, system) {
    if (!system && !settings?.captions) return;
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
    const v = mainVideo();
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
      if (msg.retry) { // the translator is not ready yet: read this picture again in 2.5 s
        full?.close();
        lastThumb = null;
        lastRead = performance.now() + 1500;
        return;
      }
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

  // ---- Subtitles mode ------------------------------------------------------------------
  let settings = null; // last {mode, sec, auto, screen, captions} from the extension; null = off
  const files = new Map(); // url -> {url, text, raw (all cues), cues (English) or null, at, video, usedFor}
  const revealed = new Set(); // text tracks switched on here so that the browser loads them
  let list = { key: null, sentences: [] }; // what was last sent to the offscreen document
  let timer = 0;
  let scanned = 0;
  let clockVideo = null;

  // The video to follow: the largest, but a muted loop (banner, preview) counts for little.
  const weight = (v) => v.offsetWidth * v.offsetHeight * (v.muted || v.loop ? 0.1 : 1);
  const mainVideo = () => videos().filter((x) => x.offsetWidth > 0).sort((a, b) => weight(b) - weight(a))[0];
  const toOffscreen = (msg) => chrome.runtime.sendMessage({ target: 'offscreen', ...msg }).catch(() => {});

  // Subtitles the browser itself knows: <track> elements and tracks a player adds by script.
  function trackCues(v) {
    const tracks = [...v.textTracks].filter((t) => t.kind === 'subtitles' || t.kind === 'captions');
    const named = (t) => /^en\b/i.test(t.language) || /english/i.test(t.label);
    let best = null;
    for (const t of tracks.sort((a, b) => named(b) - named(a))) {
      if (t.mode === 'disabled' && (named(t) || (!t.language && !t.label))) { t.mode = 'hidden'; revealed.add(t); }
      if (!t.cues?.length || best) continue;
      best = LTSubs.english(LTSubs.tidy([...t.cues].map((c) => ({ start: c.startTime, end: c.endTime, text: LTSubs.speakable(c.text || '') }))
        .filter((c) => c.text && c.end > c.start)), named(t));
    }
    return { cues: best, other: tracks.length > 0 && !tracks.some(named) };
  }

  // The sentences for the video as it is now; sent only when they changed.
  const pick = LTSubs.picker();
  const merged = new Map(); // subtitles that came in pieces
  let loads = 0; // counts the videos loaded into the player
  const pageId = () => location.pathname + (new URLSearchParams(location.search).get('v') || '');
  function findSubtitles(v, force) {
    const track = trackCues(v);
    // Also when a track has the cues: the same file must not look unused when the next video comes.
    const file = pick(ownFiles(), { loads, duration: v.duration, page: pageId() }, Date.now());
    const cues = track.cues || file?.cues || [];
    const last = cues[cues.length - 1];
    const key = cues.length ? `${cues.length}|${cues[0].start}|${cues[0].text}|${last.end}|${last.text}` : '';
    if (key === list.key && !force) return;
    list = { key, sentences: LTSubs.sentences(cues), other: track.other };
    toOffscreen({ type: 'subs', sentences: list.sentences });
  }
  // On YouTube the address of a caption file names its video.
  function ownFiles() {
    const id = /(^|\.)youtube\.com$/.test(location.hostname) && new URLSearchParams(location.search).get('v');
    return LTSubs.joinPieces([...files.values()].filter((f) => !id || !f.video || f.video === id), merged);
  }

  const pictureDelay = () => (settings.mode === 'live' ? setDelay(settings.sec, settings.auto, settings.screen)
    // The subtitles are timed to the video, so the picture only waits for on-screen text.
    : settings.screen ? setDelay(1.5, false, true) : setDelay(0));

  function tick() {
    // Players create their <video> late or replace it between lessons.
    if (view && (!view.video.isConnected || !view.video.offsetWidth)) { view.stop(); view = null; }
    if (!view) pictureDelay();
    sendClock();
  }

  let reported = false; // the offscreen document knows a video of this frame
  function sendClock() {
    if (!settings) return;
    const v = mainVideo();
    if (!v) {
      if (reported) toOffscreen({ type: 'noVideo' });
      reported = false;
      clockVideo = null;
      list.key = null;
      return;
    }
    if (v !== clockVideo) { clockVideo = v; scanned = 0; loads++; }
    const ad = !!document.querySelector('.html5-video-player.ad-showing'); // YouTube plays ads in the same <video>
    const now = Date.now();
    if (settings.mode === 'subtitles' && !ad && now - scanned > 1000) { scanned = now; findSubtitles(v); }
    reported = true;
    toOffscreen({
      type: 'clock', time: v.currentTime, rate: v.playbackRate || 1, delay: view ? view.delay / 1000 : 0,
      stopped: v.paused || v.ended || v.seeking || v.readyState < 3 || !v.playbackRate || ad, paused: v.paused && !v.ended,
      area: weight(v), other: list.other || ownFiles().some((f) => !f.cues),
    });
  }
  // Media events also arrive when the tab is in the background, where timers are slowed down.
  for (const type of ['play', 'playing', 'pause', 'waiting', 'seeking', 'seeked', 'ratechange', 'timeupdate', 'ended']) {
    document.addEventListener(type, (e) => { if (e.target === mainVideo()) sendClock(); }, true);
  }
  document.addEventListener('loadedmetadata', (e) => {
    if (e.target === mainVideo()) { loads++; scanned = 0; }
  }, true);

  function addFile({ url, at, text }) {
    if (LTSubs.notSpeech(url)) return;
    const known = files.get(url);
    if (known?.text === text) { known.at = at; } else {
      const cues = LTSubs.parse(text);
      if (!cues.length) return;
      let video = null;
      try { video = new URL(url).searchParams.get('v'); } catch {}
      files.set(url, { url, text, raw: cues, cues: LTSubs.english(cues, LTSubs.saysEnglish(url)), at, video, usedFor: known?.usedFor ?? null });
    }
    while (files.size > 120) files.delete(files.keys().next().value);
    scanned = 0;
    sendClock();
  }

  // The extension notes subtitle requests itself; this finds files that came from a cache.
  (function watchResources() {
    const check = (name) => {
      if (/\.(srt|vtt|webvtt)(\?|#|$)/i.test(name)) chrome.runtime.sendMessage({ type: 'subsUrl', url: name }).catch(() => {});
    };
    try {
      new PerformanceObserver((l) => l.getEntries().forEach((e) => check(e.name))).observe({ type: 'resource', buffered: true });
    } catch {}
  })();

  function endSubtitles() {
    for (const t of revealed) if (t.mode === 'hidden') t.mode = 'disabled';
    revealed.clear();
    list = { key: null, sentences: [] };
  }

  // Picture and speech mode for the current settings.
  function applyMode() {
    pictureDelay();
    if (!timer) timer = setInterval(tick, 250);
    if (settings.mode === 'subtitles') {
      list.key = null; // send them again: the offscreen document starts from nothing
      scanned = 0;
    } else {
      endSubtitles();
    }
    sendClock();
  }

  function resume() {
    for (const v of videos()) if (v.__ltAutoPaused) { v.__ltAutoPaused = false; v.play().catch(() => {}); }
  }

  function onMessage(msg, sender, reply) {
    if (!msg?.lt) return;
    if (msg.type === 'fetchSubs') {
      const get = (credentials) => fetch(msg.url, { credentials }).then((r) => (r.ok ? r.text() : null)).catch(() => null);
      get('same-origin').then((t) => t || get('include')).then(reply);
      return true;
    }
    if (msg.type === 'mode') { settings = msg; applyMode(); }
    else if (msg.type === 'subsFile') addFile(msg);
    else if (msg.type === 'screen') view?.onScreen(msg);
    else if (msg.type === 'syncSample') { if (view?.auto) view.addSample(msg.sec); }
    else if (msg.type === 'caption') caption(msg.text, msg.duration, msg.system);
    else if (msg.type === 'control' && msg.action === 'pause') {
      for (const v of videos()) if (!v.paused) { v.__ltAutoPaused = true; v.pause(); }
    } else if (msg.type === 'control' && msg.action === 'play') resume();
    else if (msg.type === 'stopped') {
      resume();
      box?.remove();
      endSubtitles();
      clearInterval(timer);
      timer = 0;
      settings = null;
      setDelay(0);
    }
  }
  chrome.runtime.onMessage.addListener(onMessage);
  // Injected after the start (a new page or iframe in the translated tab): fetch the settings.
  chrome.runtime.sendMessage({ type: 'hello' }).then((m) => onMessage(m)).catch(() => {});
})();
