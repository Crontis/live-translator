// Offscreen document: captures the tab's audio, streams it to the server, and plays the
// English speech that comes back. Capturing a tab mutes it for the user, so the original
// audio is only heard through `origGain` (volume 0 by default).
let cfg = null;
let stream = null;
let capCtx = null;   // 16 kHz context feeding the worklet
let playCtx = null;  // output: original (gain) + translated speech
let origGain = null;
let ws = null;
let pendingHeader = null;
let backlog = 0;           // seconds of Chinese the server has not translated yet
let subsActive = false;    // speaking the video's subtitles: no audio goes to the server
const cueAudio = new Map(); // subtitle sentence id -> {header, samples}, synthesized ahead
const cueWanted = new Map(); // id -> time until which a late-arriving sentence may still play
let nextTime = 0;
let sources = new Set();
let autoPaused = false;
let lagTimer = null;
let reconnectTimer = null;
let stopping = false;

const send = (msg) => chrome.runtime.sendMessage(msg).catch(() => {});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.target !== 'offscreen') return;
  if (msg.type === 'start') start(msg.streamId, msg.settings);
  else if (msg.type === 'stop') stop();
  else if (msg.type === 'reset') resetPlayback(true);
  else if (msg.type === 'settings') applySettings(msg.settings);
  else if (msg.type === 'subsMode') setSubsMode(msg.active);
  else if (msg.type === 'speak' && ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'speak', id: msg.id, text: msg.text, dur: msg.dur }));
  } else if (msg.type === 'playCue') playCue(msg.id);
  else if (msg.type === 'frame' && ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'frame', id: msg.id, jpeg: msg.jpeg }));
  }
});

async function start(streamId, settings) {
  await stop();
  stopping = false;
  cfg = settings;
  stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    video: false,
  });
  stream.getAudioTracks()[0].addEventListener('ended', () => send({ type: 'ended', reason: 'capture track ended' }));

  playCtx = new AudioContext({ latencyHint: 'playback' });
  origGain = playCtx.createGain();
  playCtx.createMediaStreamSource(stream).connect(origGain).connect(playCtx.destination);

  capCtx = new AudioContext({ sampleRate: 16000 });
  await capCtx.audioWorklet.addModule('pcm-worklet.js');
  const node = new AudioWorkletNode(capCtx, 'pcm-sender');
  node.port.onmessage = (e) => { if (!subsActive && ws?.readyState === WebSocket.OPEN) ws.send(e.data); };
  capCtx.createMediaStreamSource(stream).connect(node);
  // The worklet only runs while connected to the graph; route it into a muted gain.
  const sink = capCtx.createGain();
  sink.gain.value = 0;
  node.connect(sink).connect(capCtx.destination);

  applySettings(cfg);
  connect();
  lagTimer = setInterval(checkLag, 250);
}

function applySettings(settings) {
  cfg = settings;
  if (origGain) origGain.gain.value = Number(cfg.originalVolume) || 0;
  if (!cfg.autoSync && autoPaused) control('play');
  sendConfig();
}

let sentConfig = null;
function sendConfig(force) {
  const msg = JSON.stringify({ type: 'config', hold: !!cfg.holdPhrases, topic: cfg.topic || '' });
  if (ws?.readyState !== WebSocket.OPEN || (msg === sentConfig && !force)) return;
  ws.send(msg);
  sentConfig = msg;
}

function connect() {
  let loading = null; // what the server is still loading, if it says so
  ws = new WebSocket(cfg.serverUrl);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => sendConfig(true);
  ws.onmessage = (e) => {
    if (typeof e.data === 'string') {
      const m = JSON.parse(e.data);
      if (m.type === 'tts') pendingHeader = m;
      else if (m.type === 'status') {
        if (m.state === 'ready') send({ type: 'caption', text: '▶ translator connected', system: true });
        else loading = m.detail;
      } else if (m.type === 'backlog') backlog = m.sec;
      else if (m.type === 'screen') send({ type: 'screen', id: m.id, items: m.items });
      return;
    }
    if (pendingHeader?.cue != null) cueArrived(pendingHeader, new Float32Array(e.data));
    else if (pendingHeader) play(pendingHeader, new Float32Array(e.data));
    pendingHeader = null;
  };
  ws.onclose = () => {
    if (stopping) return;
    send({
      type: 'caption',
      system: true,
      text: loading != null ? `⏳ translator is starting: ${loading}…`
        : '⚠ translator is not running. Start it with "live-translator" in the Terminal app',
    });
    reconnectTimer = setTimeout(connect, 2000);
  };
}

function play(header, samples) {
  const buf = playCtx.createBuffer(1, samples.length, header.sr);
  buf.copyToChannel(samples, 0);
  const src = playCtx.createBufferSource();
  src.buffer = buf;
  src.connect(playCtx.destination);
  const at = Math.max(playCtx.currentTime + 0.05, nextTime);
  src.start(at);
  nextTime = at + buf.duration;
  sources.add(src);
  src.onended = () => sources.delete(src);
  const delayMs = (at - playCtx.currentTime) * 1000;
  src.captionTimer = setTimeout(() => send({ type: 'caption', text: header.text, duration: buf.duration }), delayMs);
  // For the self-adjusting picture delay: how late the picture must be so that the English
  // for a piece starts when the picture shows that piece starting.
  if (header.first && header.lag != null) {
    send({ type: 'syncSample', sec: header.lag + (at - playCtx.currentTime) + header.src_dur });
  }
}

function setSubsMode(active) {
  if (active === subsActive) return;
  subsActive = active;
  // Drop whatever live translation was still queued; the subtitles take over (or back).
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'reset' }));
  send({ type: 'caption', text: active ? '▶ speaking the video\'s English subtitles' : '▶ translating live', system: true });
}

function playCue(id) {
  const a = cueAudio.get(id);
  if (a) { cueAudio.delete(id); play(a.header, a.samples); } else cueWanted.set(id, Date.now() + 1500);
}

function cueArrived(header, samples) {
  const until = cueWanted.get(header.cue);
  cueWanted.delete(header.cue);
  if (until && Date.now() < until) { play(header, samples); return; }
  if (until) return; // too late
  cueAudio.set(header.cue, { header, samples });
  while (cueAudio.size > 80) cueAudio.delete(cueAudio.keys().next().value);
}

function resetPlayback(tellServer) {
  for (const s of sources) { clearTimeout(s.captionTimer); try { s.stop(); } catch {} }
  sources.clear();
  nextTime = 0;
  backlog = 0;
  pendingHeader = null;
  if (tellServer && ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'reset' }));
  if (autoPaused) control('play');
}

// Keep the video from running away from the translation: pause it while too much
// English is queued, resume once the queue has drained.
let lagTick = 0;
function checkLag() {
  if (!playCtx) return;
  const queued = Math.max(0, nextTime - playCtx.currentTime);
  // Once a second, tell the server how much English is waiting to be played; it only speeds
  // the voice up beyond 1.2x when this piles up.
  if (++lagTick % 4 === 0 && ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'playlag', sec: Math.round(queued * 10) / 10 }));
  }
  if (!cfg.autoSync) return;
  // Queued English plus Chinese still waiting at the server: pause before the gap shows.
  const lag = queued + backlog;
  if (!autoPaused && lag > cfg.maxLag) control('pause');
  else if (autoPaused && queued < 1.0 && backlog === 0) control('play');
}

function control(action) {
  autoPaused = action === 'pause';
  send({ type: 'control', action });
}

async function stop() {
  stopping = true;
  subsActive = false;
  cueAudio.clear();
  cueWanted.clear();
  clearInterval(lagTimer);
  clearTimeout(reconnectTimer);
  if (autoPaused) control('play');
  resetPlayback(false);
  ws?.close();
  ws = null;
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  await capCtx?.close().catch(() => {});
  await playCtx?.close().catch(() => {});
  capCtx = playCtx = origGain = null;
}
