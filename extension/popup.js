const $ = (id) => document.getElementById(id);
const fields = ['serverUrl', 'originalVolume', 'autoSync', 'maxLag', 'videoDelay', 'videoDelayAuto', 'screenText', 'useSubtitles', 'holdPhrases'];

function read() {
  return {
    serverUrl: $('serverUrl').value.trim(),
    originalVolume: Number($('originalVolume').value),
    autoSync: $('autoSync').checked,
    maxLag: Number($('maxLag').value) || 6,
    videoDelay: Math.max(0, Number($('videoDelay').value) || 0),
    videoDelayAuto: $('videoDelayAuto').checked,
    screenText: $('screenText').checked,
    useSubtitles: $('useSubtitles').checked,
    holdPhrases: $('holdPhrases').checked,
  };
}

async function save() {
  $('ovv').textContent = Math.round(read().originalVolume * 100) + '%';
  await chrome.runtime.sendMessage({ type: 'settings', settings: read() });
}

async function render() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const st = await chrome.runtime.sendMessage({ type: 'status' });
  const s = st.settings;
  $('serverUrl').value = s.serverUrl;
  $('originalVolume').value = s.originalVolume;
  $('ovv').textContent = Math.round(s.originalVolume * 100) + '%';
  $('autoSync').checked = s.autoSync;
  $('maxLag').value = s.maxLag;
  $('videoDelay').value = s.videoDelay;
  $('videoDelayAuto').checked = s.videoDelayAuto;
  $('screenText').checked = s.screenText;
  $('useSubtitles').checked = s.useSubtitles;
  $('pictureDelay').textContent = s.videoDelayAuto && st.pictureDelay != null ? `(now ${st.pictureDelay} s)` : '';
  $('holdPhrases').checked = s.holdPhrases;
  const here = st.running && st.tabId === tab.id;
  $('toggle').textContent = here ? 'Stop translating' : 'Translate this tab';
  $('status').textContent = !st.running ? 'Idle.' : !here ? 'Translating another tab.'
    : st.subtitles ? `Speaking the video's English subtitles (${st.subtitles} sentences).` : 'Translating this tab live.';
  $('toggle').onclick = async () => {
    try {
      if (here) {
        await chrome.runtime.sendMessage({ type: 'stop' });
      } else {
        await save();
        const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
        await chrome.runtime.sendMessage({ type: 'start', tabId: tab.id, streamId });
      }
      render();
    } catch (e) {
      $('status').textContent = 'Error: ' + e.message;
    }
  };
}

for (const f of fields) $(f).addEventListener('change', save);
$('originalVolume').addEventListener('input', save);
render();
