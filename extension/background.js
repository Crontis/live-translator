// Service worker: owns the offscreen document and relays messages between it and the tab.
const state = { running: false, tabId: null, pictureDelay: null, subtitles: 0 };
const DEFAULTS = {
  serverUrl: 'ws://127.0.0.1:8765',
  topic: '',           // what the video is about, for the translator ('' = the server's --topic)
  originalVolume: 0,   // 0..1, how much of the Chinese audio stays audible
  autoSync: true,      // pause the video while the translation lags behind
  maxLag: 6,           // seconds of queued English before the video is paused
  videoDelay: 5,       // seconds the picture is shown late, so it lines up with the English (0 = off)
  videoDelayAuto: true, // adjust that delay to the measured lag of the English (videoDelay is the start value)
  screenText: true,    // translate Chinese text in the picture (needs the delayed picture)
  useSubtitles: true,  // speak the video's own English subtitles when it has them
  holdPhrases: false,  // let the server wait (max 4 s) for the rest of an unfinished phrase
};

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

// content.js runs only in the tab being translated: injected into all its frames on start,
// and into every frame that finishes loading there later (navigation, a player iframe).
async function inject(tabId, frameIds) {
  const target = frameIds ? { tabId, frameIds } : { tabId, allFrames: true };
  await chrome.scripting.executeScript({ target, files: ['content.js'] })
    .catch((e) => console.log('inject:', e.message));
}

async function modeMessage() {
  const s = await settings();
  return { type: 'videoDelay', sec: s.videoDelay, auto: s.videoDelayAuto, screen: s.screenText, subs: s.useSubtitles };
}

function toTab(msg) {
  if (state.tabId == null) return;
  chrome.tabs.sendMessage(state.tabId, { lt: true, ...msg }).catch(() => {});
}

async function stop(reason) {
  if (!state.running) return;
  state.running = false;
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'stop' }).catch(() => {});
  toTab({ type: 'stopped' });
  chrome.action.setBadgeText({ text: '' });
  console.log('stopped:', reason);
  state.tabId = null;
  state.pictureDelay = null;
  state.subtitles = 0;
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.target === 'offscreen') return; // meant for the offscreen document
  (async () => {
    switch (msg.type) {
      case 'start': {
        if (state.running) await stop('restart');
        await ensureOffscreen();
        state.running = true;
        state.tabId = msg.tabId;
        chrome.action.setBadgeBackgroundColor({ color: '#2b7' });
        chrome.action.setBadgeText({ text: 'EN' });
        await chrome.runtime.sendMessage({
          target: 'offscreen', type: 'start', streamId: msg.streamId, settings: await settings(),
        });
        await inject(msg.tabId);
        toTab(await modeMessage());
        reply({ ok: true });
        break;
      }
      case 'stop':
        await stop('user');
        reply({ ok: true });
        break;
      case 'status':
        reply({ ...state, settings: await settings() });
        break;
      case 'settings':
        await chrome.storage.local.set(msg.settings);
        chrome.runtime.sendMessage({ target: 'offscreen', type: 'settings', settings: await settings() }).catch(() => {});
        if (state.running) toTab(await modeMessage());
        reply({ ok: true });
        break;
      // From the offscreen document
      case 'screen':     // {id, items} English for on-screen text, from the offscreen document
      case 'syncSample': // {sec} from the offscreen document, for the self-adjusting picture delay
      case 'control':   // {action: 'pause' | 'play'}
      case 'caption':   // {text}
        toTab(msg);
        break;
      case 'ended':
        await stop(msg.reason || 'capture ended');
        break;
      // From the content script in the captured tab
      case 'hello': // a frame was just injected: its settings, or null if the tab is no longer translated
        reply(state.running && sender.tab?.id === state.tabId ? { lt: true, ...(await modeMessage()) } : null);
        break;
      case 'speak':    // {id, text, dur} subtitle sentence to synthesize ahead of time
      case 'playCue':  // {id} play that sentence now
        if (state.running && sender.tab?.id === state.tabId) {
          chrome.runtime.sendMessage({ ...msg, target: 'offscreen' }).catch(() => {});
        }
        break;
      case 'subsMode': // {active, count} the tab speaks its subtitles instead of translating live
        if (state.running && sender.tab?.id === state.tabId) {
          state.subtitles = msg.active ? msg.count : 0;
          chrome.runtime.sendMessage({ target: 'offscreen', type: 'subsMode', active: msg.active }).catch(() => {});
        }
        break;
      case 'frame': // {id, jpeg} video frame whose text should be read, to the server
        if (state.running && sender.tab?.id === state.tabId) {
          chrome.runtime.sendMessage({ target: 'offscreen', type: 'frame', id: msg.id, jpeg: msg.jpeg }).catch(() => {});
        }
        break;
      case 'pictureDelay': // {sec} current picture delay, shown in the popup
        if (sender.tab?.id === state.tabId) state.pictureDelay = msg.sec;
        break;
      case 'seeked':
        if (state.running && sender.tab?.id === state.tabId) {
          chrome.runtime.sendMessage({ target: 'offscreen', type: 'reset' }).catch(() => {});
        }
        break;
    }
  })();
  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => { if (tabId === state.tabId) stop('tab closed'); });
chrome.webNavigation.onCompleted.addListener(({ tabId, frameId }) => {
  if (state.running && tabId === state.tabId) inject(tabId, [frameId]);
});
