// Offscreen document: captures the tab's audio and plays the English speech. Capturing a tab
// mutes it for the user, so the original audio is only heard through `origGain`.
//
// Live mode: streams the tab's audio to the server and plays the English that comes back.
// Subtitles mode: the tab reports its English subtitles and the playback position; each sentence
// is synthesized by the server ahead of time and played when the picture gets there. Without a
// server the computer's own voice reads them.
let cfg = null;
let tabId = null;
let stream = null;
let capCtx = null;   // 16 kHz context feeding the worklet (live mode only)
let playCtx = null;  // output: original (gain) + translated speech
let origGain = null;
let ws = null;
let server = { state: 'offline', detail: '' }; // what the server said last
let pendingHeader = null;
let backlog = 0;           // seconds of Chinese the server has not translated yet
let nextTime = 0;           // when the speech scheduled so far ends (playCtx time)
let newestStart = 0;        // when the newest piece of it starts
let sources = new Set();
let autoPaused = false;
let lagTimer = null;
let subsTimer = null;
let reconnectTimer = null;
let meter = null;          // measures whether the tab makes any sound
let lastSound = 0;         // when it last did
let lastSpoken = 0;        // when English was last started
let startedAt = 0;

const live = () => cfg?.mode === 'live';
const online = () => ws?.readyState === WebSocket.OPEN && server.state === 'ready';
const send = (msg) => chrome.runtime.sendMessage(msg).catch(() => {});
const notice = (text) => send({ type: 'caption', text, system: true });

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.target !== 'offscreen') return;
  if (['subs', 'clock', 'noVideo'].includes(msg.type)) { // the content script, reporting directly
    if (!stream || sender.tab?.id !== tabId) return;
      if (msg.type === 'subs') setSentences(frame(sender.frameId), msg.sentences);
    else if (msg.type === 'noVideo') frames.delete(sender.frameId);
    else { Object.assign(frame(sender.frameId), { clock: msg, at: Date.now() }); if (live()) sendConfig(); }
    return;
  }
  switch (msg.type) {
    case 'start':
      start(msg).then(() => reply({ ok: true }), async (e) => {
        await stop();
        reply({ ok: false, error: e.message });
      });
      return true;
    case 'stop': stop().then(() => reply({ ok: true }), () => reply({ ok: true })); return true;
    case 'settings': applySettings(msg.settings).then(() => reply({ ok: true })); return true;
    case 'status': reply(stream ? status() : null); return;
    case 'frameGone': if (msg.frameId === 0) frames.clear(); else frames.delete(msg.frameId); return;
    case 'reset': if (live()) resetPlayback(true); return;
    case 'frame':
      if (online()) ws.send(JSON.stringify({ type: 'frame', id: msg.id, jpeg: msg.jpeg }));
      else send({ type: 'screen', id: msg.id, items: [], retry: true });
      return;
  }
});

async function start(msg) {
  await stop();
  cfg = msg.settings;
  tabId = msg.tabId;
  startedAt = Date.now();
  stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: msg.streamId } },
    video: false,
  });
  stream.getAudioTracks()[0].addEventListener('ended', () => send({ type: 'ended', reason: 'capture track ended' }));

  playCtx = new AudioContext({ latencyHint: 'playback' });
  origGain = playCtx.createGain();
  origGain.gain.value = live() ? Number(cfg.originalVolume) || 0 : 1;
  const tab = playCtx.createMediaStreamSource(stream);
  tab.connect(origGain).connect(playCtx.destination);
  meter = playCtx.createAnalyser();
  tab.connect(meter);

  await startMode();
  lagTimer = setInterval(checkLag, 250);
}

// Everything that differs between the modes; also called when the mode changes while running.
let runs = 0;
async function startMode() {
  if (!stream) return; // stopped meanwhile
  const run = ++runs;
  if (live()) await captureForServer();
  if (run !== runs) return; // stopped or switched meanwhile
  if (!live()) subsTimer = setInterval(subsTick, 100);
  updateVolume();
  connect();
}

async function endMode() {
  runs++;
  clearInterval(subsTimer);
  clearTimeout(reconnectTimer);
  const old = ws;
  ws = null; // its handlers ignore everything from now on
  old?.close();
  server = { state: 'offline', detail: '' };
  resetPlayback(false);
  forgetSubtitles();
  const ctx = capCtx;
  capCtx = null;
  await ctx?.close().catch(() => {});
}

async function captureForServer() {
  const ctx = capCtx = new AudioContext({ sampleRate: 16000 });
  await ctx.audioWorklet.addModule('pcm-worklet.js').catch((e) => { if (ctx === capCtx) throw e; });
  if (ctx !== capCtx) return; // stopped or switched meanwhile
  const node = new AudioWorkletNode(ctx, 'pcm-sender');
  node.port.onmessage = (e) => { if (live() && online()) ws.send(e.data); };
  ctx.createMediaStreamSource(stream).connect(node);
  // The worklet only runs while connected to the graph; route it into a muted gain.
  const sink = ctx.createGain();
  sink.gain.value = 0;
  node.connect(sink).connect(ctx.destination);
}

let switching = Promise.resolve(); // mode changes, one after the other
async function applySettings(settings) {
  const before = cfg;
  cfg = settings;
  if (!stream) return;
  if (before.mode !== cfg.mode || before.serverUrl !== cfg.serverUrl) {
    startedAt = Date.now();
    switching = switching.then(endMode).then(startMode).catch((e) => console.error(e));
    return switching;
  }
  updateVolume();
  if (!cfg.autoSync && autoPaused) control('play');
  sendConfig();
}

// In subtitles mode the original stays audible until there is something to speak instead.
function updateVolume() {
  if (!origGain) return;
  const volume = live() || leader()?.sentences?.length ? Number(cfg.originalVolume) || 0 : 1;
  if (origGain.gain.value !== volume) origGain.gain.value = volume;
}

// ---- Server connection ---------------------------------------------------------------------
let sentConfig = null;
function sendConfig(force) {
  const msg = JSON.stringify({ type: 'config', hold: !!cfg.holdPhrases, topic: cfg.topic || '', rate: leader()?.clock.rate || 1 });
  if (!online() || (msg === sentConfig && !force)) return; // rate: the speed of the video
  ws.send(msg);
  sentConfig = msg;
}

function connect() {
  let sock;
  let said = null; // the status this connection started with
  try {
    sock = new WebSocket(new URL(live() ? '/live' : '/subtitles', cfg.serverUrl));
  } catch {
    server = { state: 'offline', detail: '' };
    notice('⚠ the server address in the settings is not valid');
    return;
  }
  ws = sock;
  sock.binaryType = 'arraybuffer';
  sock.onmessage = (e) => {
    if (sock !== ws) return;
    if (typeof e.data !== 'string') {
      const header = pendingHeader;
      pendingHeader = null;
      if (header?.cue != null) cueArrived(header, new Float32Array(e.data));
      else if (header) play(header, new Float32Array(e.data));
      return;
    }
    const m = JSON.parse(e.data);
    if (m.type === 'tts') pendingHeader = m;
    else if (m.type === 'status') {
      said = m;
      server = { state: m.state, detail: m.detail };
      if (m.state !== 'ready') return;
      sendConfig(true);
      if (live()) notice('▶ translator connected');
    } else if (m.type === 'backlog') backlog = m.sec;
    else if (m.type === 'screen') send({ type: 'screen', id: m.id, items: m.items, retry: m.retry });
    else if (m.type === 'cueFailed') { inFlight.delete(m.cue); cueAudio.set(m.cue, null); }
  };
  sock.onclose = () => {
    if (sock !== ws) return;
    if (!said || said.state === 'ready') server = { state: 'offline', detail: '' };
    pendingHeader = null;
    backlog = 0;
    inFlight.clear(); // asked for, but never answered: ask again after reconnecting
    if (live()) {
      notice(server.state === 'loading' ? `⏳ ${server.detail}…`
        : server.state === 'offline' ? '⚠ translator is not running. Start it with "live-translator" in the Terminal app'
          : `⚠ ${server.detail}`);
    }
    reconnectTimer = setTimeout(connect, live() ? 2000 : 4000);
  };
}

// ---- Playing speech ------------------------------------------------------------------------
function play(header, samples) {
  if (playCtx.state === 'suspended') playCtx.resume();
  const buf = playCtx.createBuffer(1, samples.length, header.sr);
  buf.copyToChannel(samples, 0);
  const src = playCtx.createBufferSource();
  src.buffer = buf;
  src.connect(playCtx.destination);
  // Never over other speech, be it from the server or the computer's own voice.
  const at = playCtx.currentTime + Math.max(0.05, nextTime - playCtx.currentTime, (systemUntil - Date.now()) / 1000);
  src.start(at);
  nextTime = at + buf.duration;
  sources.add(src);
  src.onended = () => sources.delete(src);
  const delayMs = (at - playCtx.currentTime) * 1000;
  src.captionTimer = setTimeout(() => send({ type: 'caption', text: header.text, duration: buf.duration }), delayMs);
  lastSpoken = Date.now();
  newestStart = at;
  // For the self-adjusting picture delay: how late the picture must be so that the English
  // for a piece starts when the picture shows that piece starting.
  if (header.first && header.lag != null) {
    send({ type: 'syncSample', sec: header.lag + (at - playCtx.currentTime) + header.src_dur });
  }
}

function stopSpeech() {
  for (const s of sources) { clearTimeout(s.captionTimer); try { s.stop(); } catch {} }
  sources.clear();
  clearTimeout(systemTimer);
  nextTime = newestStart = 0;
  if (systemUntil) { send({ type: 'systemVoiceStop' }); systemUntil = systemStart = 0; }
}

function resetPlayback(tellServer) {
  stopSpeech();
  backlog = 0;
  if (tellServer && online()) ws.send(JSON.stringify({ type: 'reset' }));
  if (autoPaused) control('play');
}

// ---- Subtitles mode ------------------------------------------------------------------------
const AHEAD = 30;    // seconds of video for which the speech is prepared
const IN_FLIGHT = 2; // sentences at the server at a time, so that a seek is served at once
const frames = new Map();   // frameId -> {clock, at, sentences} as reported by the tab
const cueAudio = new Map(); // sentence key -> {header, samples}, or null if it cannot be spoken
const rates = new Set();     // playback speeds seen
const inFlight = new Map(); // keys the server is working on -> since when
let spokenTo = -Infinity;   // start of the last sentence spoken or missed; only later ones are due
let current = null;         // the frame whose subtitles are spoken
let lastPos = null;
let lastPosAt = 0;
let systemUntil = 0;        // when the computer's own voice will be done
let systemTimer = 0;
let systemStart = 0;        // when it starts the newest sentence
const LATE = 1.5;           // seconds a sentence may wait for the one before, until the video pauses
const STUCK = 8000;         // ms without an answer after which the server counts as stuck
let announced = '';
let lastSentence = null;    // the newest one that was spoken
let held = false;           // the speech is paused together with the video
let heldAt = 0;
let slowUntil = 0;          // the server missed a sentence: until then, don't wait for it

const frame = (id) => {
  if (!frames.has(id)) frames.set(id, { clock: null, at: 0, sentences: [] });
  return frames.get(id);
};
// The frame with the player: one that still reports, then one with subtitles, then the larger video.
function leader() {
  const score = (f) => [Date.now() - f.at < 5000, f.sentences.length > 0, f.clock.area];
  // Reports stop when a player is removed; in a hidden tab they are rare while it is paused.
  const gone = (f) => Date.now() - f.at > (f.clock.stopped ? 90000 : 6000);
  return [...frames.values()].filter((f) => f.clock && !gone(f)).sort((a, b) => {
    const x = score(a), y = score(b);
    return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
  })[0] || null;
}
// The video time shown right now. Between reports it is extrapolated, but not for long, so that
// nothing is spoken for a tab that hangs or went away.
function position(f) {
  const { time, rate, stopped, delay } = f.clock;
  return time + (stopped ? 0 : Math.min(Date.now() - f.at, 1500) / 1000 * rate) - delay;
}
const key = (s, rate) => `${rate}|${s.id}`;
// A sentence may still start this late, e.g. after seeking into it.
const grace = (s) => Math.min(2.5, Math.max(1, (s.end - s.start) * 0.4));

// Subtitles that arrive bit by bit can continue a sentence that was already spoken: only the
// rest of it is new.
function setSentences(f, sentences) {
  if (f === current && lastSentence) {
    const { start, end, text } = lastSentence;
    const i = sentences.findIndex((s) => s.start === start);
    const s = sentences[i];
    if (s && s.text.length > text.length && s.text.startsWith(text)) {
      const rest = s.text.slice(text.length).trim();
      if (rest) sentences.splice(i, 1, { start: end, end: s.end, text: rest, id: `${end.toFixed(2)}|${rest}` });
    }
  }
  f.sentences = sentences;
}

// Pausing the video pauses the speech in the middle of the sentence.
function hold(on) {
  if (on === held || !playCtx) return;
  held = on;
  if (on) playCtx.suspend(); else playCtx.resume();
  if (on) { heldAt = Date.now(); if (systemUntil > heldAt) send({ type: 'systemVoiceHold', hold: true }); }
  else if (systemUntil > heldAt) {
    systemStart += Date.now() - heldAt;
    systemUntil += Date.now() - heldAt;
    send({ type: 'systemVoiceHold', hold: false });
  }
}

function forgetSubtitles() {
  hold(false);
  lastSentence = null;
  slowUntil = 0;
  frames.clear();
  cueAudio.clear();
  inFlight.clear();
  spokenTo = -Infinity;
  current = lastPos = null;
  announced = '';
}

function announce(text) {
  if (text === announced) return;
  announced = text;
  notice(text);
}

function subsTick() {
  const f = leader();
  updateVolume();
  hold(!!f?.clock.paused && !autoPaused);
  if (!f) {
    if (current) { stopSpeech(); current = null; }
    return;
  }
  if (!f.sentences.length) {
    if (current) { stopSpeech(); current = null; }
    if (Date.now() - startedAt > 5000) announce(`⚠ ${status().text}`);
    return;
  }
  announce('▶ speaking the video\'s English subtitles');
  const pos = position(f);
  const { rate, stopped } = f.clock;
  const moved = pos - lastPos;
  const expected = (Date.now() - lastPosAt) / 1000 * rate;
  if (f !== current || moved < -Math.max(1, rate) || moved > expected + 1.5) { // another player, or a seek
    stopSpeech();
    spokenTo = -Infinity;
    lastSentence = null;
  }
  current = f;
  lastPos = pos;
  lastPosAt = Date.now();

  prepare(f, pos, rate);
  if (stopped) return;
  for (const s of f.sentences) {
    if (s.start > pos + 0.05) break;
    if (s.start <= spokenTo) continue;
    // Too late for it, or (with pausing switched off) the speech is too far behind.
    const late = pos - s.start;
    const asked = inFlight.get(key(s, rate)); // when the server was asked for it
    const age = asked ? Date.now() - asked : 0;
    // Asked for only now (after a seek, or at the start): give the server a fair chance.
    const soon = online() && asked && age < 2500 && pos < s.end - rate;
    if ((late > grace(s) * rate && !soon) || waiting() > 2 * LATE) { spokenTo = s.start; continue; }
    const audio = prepared(s, rate);
    if (audio) play(audio.header, audio.samples);
    else if (audio === undefined) {
      // The server is still working on it: wait as long as the sentence may be late.
      if (online() && !stuck()) {
        if (soon || late < grace(s) * rate * 0.8) break;
        if (age >= 2500) slowUntil = Date.now() + 20000;
      }
      speakWithSystemVoice(s, rate);
    } // else null: nothing to say in it
    spokenTo = s.start;
    lastSentence = s;
  }
}

// The speech for a sentence; right after a change of speed, the one prepared for the old speed.
function prepared(s, rate) {
  rates.add(rate);
  for (const r of [rate, ...rates]) if (cueAudio.has(key(s, r))) return cueAudio.get(key(s, r));
  return undefined;
}

// Seconds until the newest sentence gets its turn, because the one before is still being spoken.
const waiting = () => Math.max(0, newestStart && playCtx ? newestStart - playCtx.currentTime : 0, (systemStart - Date.now()) / 1000);
const stuck = () => Date.now() < slowUntil || [...inFlight.values()].some((t) => Date.now() - t > STUCK);

// Seconds the speech for sentence i may take: up to the next one, if there is a gap, and a little
// less than that, so that speech that started late catches up again.
function room(list, i, rate) {
  const s = list[i];
  const gap = (list[i + 1]?.start ?? Infinity) - s.start - 0.1;
  return Math.max(s.end - s.start, Math.min(gap, s.end - s.start + 1.5)) * 0.9 / rate;
}

function prepare(f, pos, rate) {
  const list = f.sentences;
  if (online()) {
    for (let i = 0; i < list.length && inFlight.size < IN_FLIGHT; i++) {
      const s = list[i];
      if (s.start > pos + AHEAD * rate) break;
      if (stuck() && s.start < pos + 3 * rate) continue; // it would only come too late again
      const k = key(s, rate);
      if (pos - s.start > grace(s) * rate || cueAudio.has(k) || inFlight.has(k)) continue;
      inFlight.set(k, Date.now());
      ws.send(JSON.stringify({ type: 'speak', id: k, text: s.text, dur: room(list, i, rate) }));
    }
  }
  for (const [k, t] of inFlight) if (Date.now() - t > 2 * STUCK) inFlight.delete(k); // ask again
  if (cueAudio.size > 60) { // keep what is coming up, and a little of what was just spoken
    const keep = new Set(list.filter((s) => s.start > pos - 15 && s.start < pos + (AHEAD + 5) * rate)
      .flatMap((s) => [...rates, rate].map((r) => key(s, r))));
    for (const k of cueAudio.keys()) if (!keep.has(k)) cueAudio.delete(k);
  }
}

function cueArrived(header, samples) {
  inFlight.delete(header.cue);
  cueAudio.set(header.cue, { header, samples });
}

function speakWithSystemVoice(s, rate) {
  const needed = s.text.length / 15 / Math.max(0.5, (s.end - s.start) * 0.9 / rate);
  const speed = Math.min(2, Math.max(1, needed));
  const duration = s.text.length / 15 / speed;
  const queued = playCtx ? Math.max(0, nextTime - playCtx.currentTime) * 1000 : 0;
  systemStart = Math.max(Date.now() + queued, systemUntil);
  systemUntil = systemStart + duration * 1000;
  lastSpoken = Date.now();
  const say = () => send({ type: 'systemVoice', text: s.text, rate: speed });
  clearTimeout(systemTimer);
  if (queued > 100) systemTimer = setTimeout(say, queued); else say();
  send({ type: 'caption', text: s.text, duration });
}

// ---- Status for the popup --------------------------------------------------------------------
// {level: 'ok' | 'wait' | 'problem', text}: what is really happening, and what to do about it.
function status() {
  const ago = (t) => `${Math.max(0, Math.round((Date.now() - t) / 1000))} s ago`;
  if (live()) {
    if (server.state === 'loading') return { level: 'wait', text: `${server.detail}…` };
    if (server.state === 'offline') return { level: 'problem', text: 'Not connected to the translator.' };
    if (server.state !== 'ready') return { level: 'problem', text: server.detail };
    if (autoPaused) return { level: 'wait', text: 'Paused until the translation catches up…' };
    if (Date.now() - lastSound > 5000) return { level: 'wait', text: 'The tab is silent. Press play, or unmute the video.' };
    if (!lastSpoken) return { level: 'wait', text: 'Listening for Chinese speech…' };
    return { level: 'ok', text: `Translating live. Last sentence ${ago(lastSpoken)}.` };
  }
  const f = leader();
  if (!f) return { level: 'problem', text: 'No video found in this tab.' };
  if (!f.sentences.length) {
    return { level: 'problem', text: (f.clock.other ? 'The subtitles this video loaded are not English. Choose English '
      : 'No subtitles found yet. Switch on English subtitles ') + 'in the player, or use Live translation.' };
  }
  const voice = online() ? (stuck() ? ' with your computer\'s voice, the voice server is too slow' : '') : ' with your computer\'s voice';
  const n = `${f.sentences.length} subtitle sentence${f.sentences.length === 1 ? '' : 's'}`;
  if (autoPaused) return { level: 'wait', text: 'Paused for a moment until the voice catches up…' };
  if (f.clock.paused) return { level: 'wait', text: `Ready to speak ${n}${voice}. Press play.` };
  const pos = position(f);
  const next = f.sentences.find((s) => s.start > pos);
  return { level: 'ok', text: `Speaking ${n}${voice}.` + (next ? ` Next in ${Math.ceil((next.start - pos) / f.clock.rate)} s.` : '') };
}

// Keep the video from running away from the speech: pause it while too much English is
// queued, resume once the queue has drained.
let lagTick = 0;
const levels = new Float32Array(2048);
function checkLag() {
  if (!playCtx) return;
  meter.getFloatTimeDomainData(levels);
  if (levels.some((x) => Math.abs(x) > 0.001)) lastSound = Date.now();
  const queued = Math.max(0, nextTime - playCtx.currentTime);
  // Once a second, tell the server how much English is waiting to be played; it only speeds
  // the voice up beyond 1.2x when this piles up.
  if (++lagTick % 4 === 0 && live() && online()) {
    ws.send(JSON.stringify({ type: 'playlag', sec: Math.round(queued * 10) / 10 }));
  }
  if (!cfg.autoSync) return;
  if (!live()) { // pause only if a sentence has to wait for the one before, not because one is long
    if (!autoPaused && waiting() > LATE) control('pause');
    else if (autoPaused && waiting() < 0.2) control('play');
    return;
  }
  // Queued English plus Chinese still waiting at the server: pause before the gap shows.
  const lag = queued + backlog;
  if (!autoPaused && lag > cfg.maxLag) control('pause');
  // Never hold the video for long without anything to hear, whatever the server reported last.
  else if (autoPaused && queued < 1.0 && (backlog === 0 || Date.now() - lastSpoken > 20000)) control('play');
}

function control(action) {
  autoPaused = action === 'pause';
  send({ type: 'control', action });
}

async function stop() {
  clearInterval(lagTimer);
  await endMode();
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  await playCtx?.close().catch(() => {});
  playCtx = origGain = meter = tabId = null;
  lastSound = lastSpoken = 0;
}
