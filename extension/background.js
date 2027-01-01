// Service worker: owns the offscreen document and relays messages between it and the tab.
// Chrome stops this worker after 30 s without events, so everything it has to remember is
// kept in chrome.storage.session and read back before any event is handled.
const state = { running: false, tabId: null, pictureDelay: null };
const subtitleUrls = {}; // tabId -> [{url, frameId, at}] subtitle files the page loaded, newest last
const DEFAULTS = {
  mode: 'subtitles',   // 'subtitles': speak the video's English subtitles; 'live': translate the Chinese speech
  serverUrl: 'ws://127.0.0.1:8765',
  topic: '',           // what the video is about, for the translator ('' = the server's --topic)
  originalVolume: 0,   // 0..1, how much of the Chinese audio stays audible
  captions: true,      // show the spoken English over the video
  // live mode
  autoSync: true,      // pause the video while the translation lags behind
  maxLag: 6,           // seconds of queued English before the video is paused
  videoDelay: 5,       // seconds the picture is shown late, so it lines up with the English (0 = off)
  videoDelayAuto: true, // adjust that delay to the measured lag of the English (videoDelay is the start value)
  screenText: true,    // translate Chinese text in the picture (needs the delayed picture)
  holdPhrases: false,  // let the server wait (max 4 s) for the rest of an unfinished phrase
  // subtitles mode
  subsScreenText: false, // the same on-screen text translation; needs the live models
};

const restored = chrome.storage.session.get(['state', 'subtitleUrls']).then((r) => {
  Object.assign(state, r.state);
  Object.assign(subtitleUrls, r.subtitleUrls);
});
const remember = () => chrome.storage.session.set({ state, subtitleUrls }).catch((e) => console.error(e));

async function settings() {
  return { ...DEFAULTS, ...(await chrome.storage.local.get(Object.keys(DEFAULTS))) };
}

async function ensureOffscreen() {
  const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (existing.length) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
    justification: 'Capture tab audio for translation and play the translated speech.',
  });
}
const toOffscreen = (msg) => chrome.runtime.sendMessage({ target: 'offscreen', ...msg }).catch(() => null);

// content.js runs only in the tab being translated: injected into all its frames on start,
// and into every frame that finishes loading there later (navigation, a player iframe).
async function inject(tabId, frameIds) {
  const target = frameIds ? { tabId, frameIds } : { tabId, allFrames: true };
  await chrome.scripting.executeScript({ target, files: ['subtitles.js', 'content.js'] })
    .catch((e) => console.log('inject:', e.message));
}

async function modeMessage() {
  const s = await settings();
  return { lt: true, type: 'mode', mode: s.mode, sec: s.videoDelay, auto: s.videoDelayAuto,
    screen: s.mode === 'live' ? s.screenText : s.subsScreenText, captions: s.captions };
}

function toTab(msg, frameId) {
  if (state.tabId == null) return Promise.resolve(null);
  return chrome.tabs.sendMessage(state.tabId, { lt: true, ...msg }, frameId == null ? {} : { frameId }).catch(() => null);
}

// ---- Subtitle files ------------------------------------------------------------------------
// The address of every subtitle file a page loads is noted (in memory, until the tab moves on),
// so that files loaded before the extension was switched on are found too.
const isSubtitleUrl = (url) => {
  try {
    const u = new URL(url);
    return /\.(srt|vtt|webvtt)$/i.test(u.pathname) || (/(^|\.)youtube\.com$/.test(u.hostname) && u.pathname === '/api/timedtext');
  } catch { return false; }
};

const ownDownloads = new Map(); // url -> until when requests for it are ours

async function noteSubtitles(tabId, url, frameId) {
  await restored;
  if (tabId < 0 || url.length > 4096 || !isSubtitleUrl(url)) return;
  // Our own download of a file shows up here as well; it says nothing about the page.
  if (ownDownloads.get(url) > Date.now()) return;
  const list = subtitleUrls[tabId] ??= [];
  const known = list.findIndex((e) => e.url === url);
  if (known >= 0) list.splice(known, 1);
  const entry = { url, frameId, at: Date.now() };
  list.push(entry);
  while (list.length > 120) list.shift();
  await remember();
  if (state.running && tabId === state.tabId) await deliverSubtitles(entry);
}

// Downloads a file the way the page did (from the frame that loaded it), else from here, and
// gives its text to every frame: the player may sit in another frame than the one that loaded it.
async function deliverSubtitles(entry, onlyFrame) {
  if ((await settings()).mode !== 'subtitles') return;
  ownDownloads.set(entry.url, Date.now() + 30000);
  let text = await toTab({ type: 'fetchSubs', url: entry.url }, entry.frameId);
  // Without cookies: this request is not bound by the page's own limits.
  if (!text) text = await fetch(entry.url, { credentials: 'omit' }).then((r) => (r.ok ? r.text() : null)).catch(() => null);
  ownDownloads.set(entry.url, Date.now() + 1000);
  if (text) await toTab({ type: 'subsFile', url: entry.url, at: entry.at, text }, onlyFrame);
  else console.log('subtitle file could not be loaded:', entry.url);
}
const deliverAll = (onlyFrame) =>
  Promise.all((subtitleUrls[state.tabId] || []).map((e) => deliverSubtitles(e, onlyFrame)));

chrome.webRequest.onCompleted.addListener(
  ({ tabId, url, frameId, statusCode }) => { if (statusCode < 400) noteSubtitles(tabId, url, frameId); },
  { urls: ['*://*/*.vtt*', '*://*/*.srt*', '*://*/*.VTT*', '*://*/*.SRT*', '*://*/*.webvtt*', '*://*.youtube.com/api/timedtext*'] },
);

// ---- Start and stop ------------------------------------------------------------------------
// The computer's own voice. Only one that runs on this computer: Chrome also offers online voices.
let voice;
async function systemVoice() {
  if (voice) return voice;
  const local = (await chrome.tts.getVoices()).filter((v) => !v.remote && /^en/i.test(v.lang || ''));
  const good = /samantha|alex|ava|allison|zira|david|aria|jenny/i; // macOS also lists joke voices
  const pick = local.find((v) => good.test(v.voiceName)) || local.find((v) => /^en-us/i.test(v.lang)) || local[0];
  voice = pick ? { voiceName: pick.voiceName, lang: pick.lang } : null;
  return voice;
}

async function start(tabId, streamId) {
  if (state.running) await stop('restart');
  await ensureOffscreen();
  const started = await toOffscreen({ type: 'start', tabId, streamId, settings: await settings() });
  if (!started?.ok) throw new Error(started?.error || 'the tab\'s sound could not be captured');
  state.running = true;
  state.tabId = tabId;
  await remember();
  chrome.action.setBadgeBackgroundColor({ color: '#2b7' });
  chrome.action.setBadgeText({ text: 'EN' });
  await inject(tabId);
  await toTab(await modeMessage());
  deliverAll();
}

async function stop(reason) {
  if (!state.running) return;
  toTab({ type: 'stopped' });
  Object.assign(state, { running: false, tabId: null, pictureDelay: null });
  await remember();
  chrome.tts.stop();
  chrome.tts.resume(); // a held voice would stay silent for every other use
  chrome.action.setBadgeText({ text: '' });
  console.log('stopped:', reason);
  await toOffscreen({ type: 'stop' });
}

async function handle(msg, sender) {
  await restored;
  const fromTab = state.running && sender.tab?.id === state.tabId;
  switch (msg.type) {
    // From the popup
    case 'start':
      try {
        await start(msg.tabId, msg.streamId);
        return { ok: true };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    case 'stop':
      await stop('user');
      return { ok: true };
    case 'status':
      return { ...state, settings: await settings() };
    case 'settings': {
      const before = (await settings()).mode;
      await chrome.storage.local.set(msg.settings);
      const now = await settings();
      if (state.running) {
        await toOffscreen({ type: 'settings', settings: now });
        await toTab(await modeMessage());
        if (now.mode !== before) deliverAll();
      }
      return { ok: true };
    }
    // From the offscreen document
    case 'screen':     // {id, items} English for on-screen text
    case 'syncSample': // {sec} for the self-adjusting picture delay
    case 'control':    // {action: 'pause' | 'play'}
    case 'caption':    // {text}
      toTab(msg);
      return;
    case 'systemVoice': { // {text, rate} speak with the computer's own voice (the server is not running)
      const v = await systemVoice();
      if (v) chrome.tts.speak(msg.text, { ...v, rate: msg.rate, enqueue: true });
      return;
    }
    case 'systemVoiceStop':
      chrome.tts.stop();
      return;
    case 'systemVoiceHold': // {hold} the video was paused or goes on
      if (msg.hold) chrome.tts.pause(); else chrome.tts.resume();
      return;
    case 'ended':
      await stop(msg.reason || 'capture ended');
      return;
    // From the content script in the captured tab
    case 'hello': // a frame was just injected: its settings, or null if the tab is no longer translated
      if (!fromTab) return null;
      deliverAll(sender.frameId);
      return modeMessage();
    case 'subsUrl': // {url} a subtitle file seen in the page's resource list
      if (fromTab) await noteSubtitles(sender.tab.id, msg.url, sender.frameId);
      return;
    case 'frame': // {id, jpeg} video frame whose text should be read, to the server
      if (fromTab) toOffscreen({ type: 'frame', id: msg.id, jpeg: msg.jpeg });
      return;
    case 'pictureDelay': // {sec} current picture delay, shown in the popup
      if (fromTab) { state.pictureDelay = msg.sec; await remember(); }
      return;
    case 'seeked':
      if (fromTab) toOffscreen({ type: 'reset' });
      return;
  }
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.target === 'offscreen') return; // meant for the offscreen document
  handle(msg, sender).then(reply, (e) => { console.error(e); reply(null); });
  return true;
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await restored;
  delete subtitleUrls[tabId];
  await remember();
  if (tabId === state.tabId) stop('tab closed');
});
chrome.webNavigation.onCommitted.addListener(async ({ tabId, frameId }) => {
  await restored;
  if (state.running && tabId === state.tabId) toOffscreen({ type: 'frameGone', frameId });
  if (frameId !== 0) return;
  if (!subtitleUrls[tabId]) return;
  delete subtitleUrls[tabId]; // another page
  await remember();
});
// Both events: some pages never finish loading, and content.js runs only once per page anyway.
for (const event of [chrome.webNavigation.onDOMContentLoaded, chrome.webNavigation.onCompleted]) {
  event.addListener(async ({ tabId, frameId }) => {
    await restored;
    if (state.running && tabId === state.tabId) inject(tabId, [frameId]);
  });
}
