const $ = (id) => document.getElementById(id);
const TEXT = ['serverUrl', 'topic'];
const CHECKS = ['captions', 'autoSync', 'videoDelayAuto', 'screenText', 'subsScreenText', 'holdPhrases'];
const NUMBERS = ['originalVolume', 'maxLag', 'videoDelay'];
const modes = [...document.querySelectorAll('input[name=mode]')];
const INSTALL_LIVE = 'uv tool install --python 3.12 "live-translator[live] @ git+https://github.com/Crontis/live-translator#subdirectory=server"';

let error = ''; // why the last start failed
const mode = () => modes.find((r) => r.checked)?.value || 'subtitles';

// A number field's value within its own limits.
function number(id, fallback) {
  const { value, min, max } = $(id);
  return value.trim() === '' || Number.isNaN(Number(value)) ? fallback : Math.min(Number(max), Math.max(Number(min), Number(value)));
}
const validServer = (url) => { try { return /^wss?:$/.test(new URL(url).protocol); } catch { return false; } };

function read() {
  const s = { mode: mode() };
  for (const f of TEXT) s[f] = $(f).value.trim();
  for (const f of CHECKS) s[f] = $(f).checked;
  s.originalVolume = Number($('originalVolume').value);
  s.serverUrl ||= 'ws://127.0.0.1:8765';
  s.maxLag = number('maxLag', 6);
  s.videoDelay = number('videoDelay', 5);
  return s;
}

function showMode() {
  document.body.classList.toggle('live', mode() === 'live');
  $('ovv').textContent = Math.round(Number($('originalVolume').value) * 100) + '%';
}

async function save() {
  error = '';
  showMode();
  await chrome.runtime.sendMessage({ type: 'settings', settings: read() });
}

async function loadSettings() {
  const { settings: s } = await chrome.runtime.sendMessage({ type: 'status' });
  for (const r of modes) r.checked = r.value === s.mode;
  for (const f of [...TEXT, ...NUMBERS]) $(f).value = s[f];
  for (const f of CHECKS) $(f).checked = s[f];
  showMode();
}

async function showStatus() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const st = await chrome.runtime.sendMessage({ type: 'status' });
  const here = st.running && st.tabId === tab.id;
  // What is happening comes from the document that does the work; it is null if that is gone.
  const now = st.running ? await chrome.runtime.sendMessage({ target: 'offscreen', type: 'status' }).catch(() => null) : null;
  $('toggle').textContent = here ? 'Stop' : 'Start in this tab';
  $('pictureDelay').textContent = st.settings.videoDelayAuto && st.pictureDelay != null ? `(now ${st.pictureDelay} s)` : '';
  const shown = error ? { level: 'problem', text: error }
    : !st.running ? { level: '', text: '' }
      : !here ? { level: '', text: 'Running in another tab.' }
        : now || { level: 'problem', text: 'Stopped unexpectedly. Click Stop, then start again.' };
  $('status').className = shown.level;
  $('status').textContent = shown.text;
  $('toggle').onclick = () => toggle(here, tab.id);
}

async function toggle(here, tabId) {
  error = '';
  $('toggle').disabled = true;
  try {
    if (here) {
      await chrome.runtime.sendMessage({ type: 'stop' });
    } else {
      await save();
      const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
      const r = await chrome.runtime.sendMessage({ type: 'start', tabId, streamId });
      if (!r?.ok) throw new Error(r?.error || 'the extension did not answer');
    }
  } catch (e) {
    error = 'Could not start: ' + e.message;
  }
  $('toggle').disabled = false;
  await showStatus();
}

for (const f of [...TEXT, ...CHECKS, ...NUMBERS]) $(f).addEventListener('change', save);
for (const r of modes) r.addEventListener('change', async () => { await save(); await showServer(); await showStatus(); });
$('originalVolume').addEventListener('input', save);
$('copy').onclick = async () => {
  await navigator.clipboard.writeText($('command').textContent);
  $('copy').textContent = 'Copied';
  setTimeout(() => { $('copy').textContent = 'Copy'; }, 1500);
};

// Asks the server for its state in a mode: {state: 'ready' | 'loading' | 'missing' | 'failed' | 'offline', detail}.
// Asking for the live mode makes the server load its models.
function probe(serverUrl, liveModels) {
  return new Promise((resolve) => {
    let ws;
    const done = (result) => { clearTimeout(timer); resolve(result); ws?.close(); };
    const timer = setTimeout(() => done({ state: 'offline' }), 3000);
    try {
      ws = new WebSocket(new URL(`/status?mode=${liveModels ? 'live' : 'subtitles'}`, serverUrl));
    } catch {
      done({ state: 'offline' });
      return;
    }
    ws.onmessage = (e) => done(JSON.parse(e.data));
    ws.onclose = () => done({ state: 'offline' });
  });
}

async function showServer() {
  const asked = mode();
  const url = $('serverUrl').value.trim() || 'ws://127.0.0.1:8765';
  if (!validServer(url)) {
    $('dot').className = 'offline';
    $('serverText').textContent = 'The server address under Advanced is not valid. It looks like ws://127.0.0.1:8765';
    $('help').hidden = true;
    return;
  }
  const { state, detail } = await probe(url, asked === 'live');
  // In subtitles mode the live models are only needed for the text in the picture.
  const picture = asked === 'subtitles' && state === 'ready' && $('subsScreenText').checked ? await probe(url, true) : null;
  if (asked !== mode()) return; // switched meanwhile
  const optional = asked === 'subtitles' && state === 'offline';
  $('dot').className = optional ? 'loading' : state;
  $('serverText').textContent = state === 'ready' ? (asked === 'live' ? 'Translator is ready' : 'Natural voice is ready')
      + (!picture || picture.state === 'ready' ? '' : `. Text in the picture: ${picture.detail || picture.state}`)
    : state === 'loading' ? `${detail}…`
      : state !== 'offline' ? detail
        : optional ? 'Uses your computer\'s voice' : 'Translator is not running';
  const missing = state === 'missing' || picture?.state === 'missing';
  $('help').hidden = state !== 'offline' && !missing;
  $('helpText').textContent = missing ? 'Run this in the Terminal app, then start live-translator again:'
    : optional ? 'For a more natural voice, open the Terminal app, run this and leave the window open:'
      : 'Open the Terminal app, run this and leave the window open:';
  $('command').textContent = missing ? INSTALL_LIVE : 'live-translator';
}

async function repeat(fn, ms) {
  await fn().catch((e) => console.error(e));
  setTimeout(() => repeat(fn, ms), ms);
}
loadSettings().then(() => { repeat(showServer, 1500); repeat(showStatus, 1000); });
