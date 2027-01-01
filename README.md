# Live Translator (Chinese videos in English)

Makes a Chinese video in a browser tab (an online course, a talk, a stream) speak English. You choose between two modes:

| | **Subtitles** | **Live translation** |
|---|---|---|
| What it does | speaks the video's own English subtitles, each exactly when it is due | listens to the Chinese speech and translates it, ~2 s behind |
| Use it when | the video has English subtitles | it has none |
| Needs | only the extension; optionally the small voice server (130 MB + 350 MB voice) for a more natural voice | the full server (1.4 GB + 6 GB of models), Apple Silicon Mac |
| Chinese text in the picture | optional, needs the full server | yes |

Everything runs on your computer; no cloud services unless you choose the optional `claude` translator.

![Before and after: Chinese slide and app panels, then the same frame with English text and a caption](docs/demo.gif)

*The GIF shows one test frame as read and translated by the server and drawn the way the extension draws it, with
captions the server produced from Chinese speech about the same slide. It has no sound; in use you hear the English
voice instead of the teacher.*

> **Use it for your own viewing only.** Everything stays on your Mac: the tab's audio and frames go to the local
> server and are discarded once translated, and nothing is recorded or saved (with `--translator claude`, the
> Chinese *text* goes to the Anthropic API; audio and frames still stay local). Many course and streaming
> sites forbid copying or redistributing their content in their terms, so don't use this to record, re-publish or
> share a translated version of someone else's videos, and check the site's terms if you're unsure.

**Where it works.** Live translation works on any tab that plays sound. The Subtitles mode needs a player that loads
its English subtitles as `.srt`, `.vtt` or `.webvtt` files (also in many small pieces), as browser text tracks, or YouTube's captions. On-screen text and the
delayed picture need readable frames, so they don't work on DRM video (Netflix and the like).

## Subtitles mode

- The extension notes the address of every subtitle file the page loads, also before you click *Start* and in frames
  other than the player's, and reads the browser's own text tracks. It takes the English one; of a bilingual file it
  takes the English lines. Nothing leaves your computer: the addresses are kept in memory until the tab moves on.
- Subtitle lines are joined into sentences. With the server running, each is synthesized up to 30 s ahead and played
  when the picture reaches it. Without the server, your computer's own voice reads them.
- Seeking, pausing and the next lesson in the same player are followed (except when the next one has exactly the same
  length and address, and no subtitles of its own). If the server is too slow for a sentence, your computer's voice
  reads it instead, so nothing is skipped.
- **Playback speed:** the voice follows the video up to 1.75× its normal pace, which covers most subtitles on a video
  at 2×. When it still can't keep up (denser text, faster video), the video pauses for a moment until it has caught up;
  you can turn that off under *Advanced*, then sentences that are too late are left out.
- If there are no English subtitles, the original sound stays on and the popup says what is missing. It does not
  switch to live translation by itself; choose that mode in the popup, also while it is running.
- Switch the English subtitles on in the player if they aren't found: many players only load them then.

## Live translation mode

```
Chrome tab ──tabCapture──▶ offscreen doc ──16 kHz PCM / WebSocket──▶ server.py
   ▲  (tab is muted while captured)                                  │ Silero VAD → utterances
   │                                                                 │ Qwen3-ASR 0.6B (MLX) → Chinese text
   │                                                                 │ Qwen3-8B (MLX) → English text
   └──── English speech + captions ◀──────── float32 audio ◀─────────┘ Kokoro TTS (CPU, own thread)
```

- **The original voice is gone.** Chrome stops playing a tab's audio to the speakers while an extension captures
  it. The popup has an *Original audio volume* slider (default 0 %) if you want some of it back, e.g. for the music.
- **Captions.** The English text is also shown over the video. The caption is drawn inside the frame that holds the
  `<video>`, so it also works when the player sits in an iframe.
- **Sync.** Speech is cut into pieces at every pause of 0.25 s (or after 5 s without one), and each piece is spoken
  roughly 1.3–2 s after it ends in Chinese on an M1 Max: the VAD waits for the pause, Qwen3-ASR takes ~0.15 s, Qwen3-8B ~0.7 s (its KV cache is kept between sentences, so it only reads the new
  one), and Kokoro needs ~0.4 s for the first clause (long sentences are spoken clause by clause, synthesized on the
  CPU in parallel with the next transcription). Kokoro speeds up (max 1.6×) when
  the English is longer than the Chinese. If the translation falls behind, the utterances waiting at the server are
  joined into one (up to 15 s), so the translator gets whole sentences and fewer calls. If queued English plus
  untranslated Chinese exceeds *N* seconds, the extension pauses the video and starts it again once both have
  drained. You can turn this off in the popup.
- **Playback speed.** At a faster video speed the English is spoken faster too (up to 1.75×) and shorter pauses count as
  the end of a piece. Recognition of clear speech stays good up to about 2.5×; the English needs the time, so at 2× and
  more expect the video to pause now and then to let it catch up.
- **Seeking** drops all queued speech so you don't hear the old position.
- **Chinese text in the picture** (popup, on by default, needs the delayed picture): about once a second, when the
  picture has changed, the extension sends the full-resolution frame to the server. Apple Vision reads the Chinese
  text (~0.15–0.3 s, Neural Engine), Qwen translates new lines with the glossary (cached, so repeated text costs
  nothing; it waits while speech is being translated), and the extension covers each text line on the delayed
  picture with its English in the line's own background colour. A result is used for later frames as long as the
  picture still looks the same. Typed text (slides, panels, menus) is read reliably; handwriting partly, vertical
  handwriting not at all. English is often longer than Chinese, so the boxes get a smaller font or grow to the right.
- **Delayed picture** (popup, on by default): the real video keeps playing hidden, because its audio feeds the
  translator, and a canvas on top shows every frame N seconds later, so the picture lines up with the English.
  *Adjust the picture delay automatically* (default on) sets N for you: for every piece the server reports how long
  after the Chinese its English started (plus any wait behind earlier English in the browser), and N follows the
  median of the last 8 pieces' *piece length + lag*, so the English starts when the picture shows the piece starting.
  N drifts at most 0.05 s per second (the picture plays at 0.95–1.05× for a while), starts at the value in the popup
  (default 5 s), stays between 1.5 and 10 s, and the popup shows the current value. With the box unticked, N is fixed. The
  player controls stay clickable, and the time on the progress bar is N seconds ahead of the picture. After a seek the
  picture holds still for N seconds. Pausing stops the picture N seconds later, on the paused frame. It keeps N
  seconds of frames at up to 1280 px wide in memory (~110 MB per second of delay). 0 turns it off.

## Install

**1. The extension.** Download `live-translator-extension.zip` from the
[latest release](https://github.com/Crontis/live-translator/releases/latest) and unzip it into a folder you keep.
Open `chrome://extensions`, switch on *Developer mode* (top right), click *Load unpacked* and select that folder.
The Subtitles mode now works with your computer's voice.

**2. The server** (for the natural voice, and for live translation). Open the Terminal app and install
[uv](https://docs.astral.sh/uv/), which brings its own Python; skip this if you have uv.

```sh
curl -LsSf https://astral.sh/uv/install.sh | sh
```

Open a new Terminal window, then install **one** of these:

```sh
# the natural voice only
uv tool install --python 3.12 "git+https://github.com/Crontis/live-translator#subdirectory=server"

# with live translation: a Mac with Apple Silicon, 16 GB of memory or more, about 8 GB of free disk space
uv tool install --python 3.12 "live-translator[live] @ git+https://github.com/Crontis/live-translator#subdirectory=server"
```

**Update:** run `uv tool upgrade live-translator`, replace the contents of the extension folder with the new zip, and
click the reload arrow on the extension in `chrome://extensions`. Live translation became an optional part in 0.3: if you
used it before, run the second install command above instead of `uv tool upgrade` once.

**Uninstall:** run `uv tool uninstall live-translator`, remove the extension, and delete
`~/Library/Application Support/live-translator` and the `models--mlx-community--Qwen3-*` folders in
`~/.cache/huggingface/hub`.

## Use

1. If you installed the server, run `live-translator` in the Terminal app and leave the window open. The first start
   downloads the voice (350 MB). The live translation models (about 6 GB) are downloaded when you first choose that
   mode, and only loaded into memory when it is used.
2. Open the video, click the extension icon and choose the mode. The dot shows whether the server is ready.
3. For live translation, enter what the video is about (e.g. `cooking`, or `anime illustration in Clip Studio Paint`),
   so the translator picks the right terms. Name the software too if you know it.
4. Click **Start in this tab** and press play. The popup says what is happening, e.g. *Next in 4 s* or *No subtitles
   found yet*. Click the icon again → **Stop** to get the original audio back.

Press Ctrl+C in the Terminal window to stop the translator and free its memory. Its log prints every utterance with its
translation and timings.

## Options

`live-translator --help` lists all of them.

### Live translation: translators (`--translator`)

| Mode | How | Quality | Delay after a sentence ends |
|---|---|---|---|
| `local` (default) | Qwen3-ASR transcribes Chinese, Qwen3-8B translates with the last 3–8 sentences as context | fluent, fixes many speech-recognition errors | ~1.3–2 s |
| `claude` | same, Claude translates (needs `ANTHROPIC_API_KEY`) | best | network dependent |
| `whisper` | Whisper large-v3 translates directly | literal, weak grammar | ~1–2.5 s |

**Glossary.** For terms the translator gets wrong, create
`~/Library/Application Support/live-translator/glossary.tsv` with one Chinese term, a tab and the English term per line
(or pass `--glossary <file>`). `--glossary art` uses the included example for digital painting (tools, blend modes,
lighting and perspective vocabulary). Speech recognition gets
the Chinese terms as expected vocabulary, and the translator must use the English term whenever the Chinese one occurs.

`--asr-model` picks the speech recognition. Compared on test clips (M1 Max, error rate on clean speech / with music,
time per piece):

| Model | Errors clean / music | Time |
|---|---|---|
| `mlx-community/Qwen3-ASR-0.6B-8bit` (default) | 1.2 % / 1.1 % | 0.16 s |
| `mlx-community/Qwen3-ASR-1.7B-8bit` | 0.5 % / 1.7 % | 0.40 s |
| `mlx-community/whisper-large-v3-turbo` | 1.1 % / 6.3 % | 0.43 s |

The clips were spoken by the macOS voice, so they are cleaner than a real lesson; take the numbers as a rough guide.

`--topic "..."` sets the topic used when the popup's field is empty.

Other options: `--voice af_heart|af_bella|bf_emma|am_michael|…` (Kokoro voices), `--llm <mlx-lm repo>`,
`--asr-model <mlx whisper repo>`, `--claude-model`, `--port`, `--vad silero|energy` (speech detector, see Limits).

`--min-silence 0.25` and `--max-len 5` set how speech is cut into pieces. Shorter pieces start the English sooner but
are more often half sentences, which the translator has to translate before it knows how the sentence ends (Chinese
often puts the verb last).

*Wait for the rest of unfinished phrases* (popup, off by default): Qwen checks each piece (~0.1 s), and a piece that
stops mid-phrase, such as 接着在明暗交界线 ("then at the terminator line"), waits for the next piece and is translated
together with it. The sentences come out right, but those sentences are heard 4–7 s after the teacher instead of
~2 s, and with a teacher who pauses mid-phrase a lot that is about half of them. It waits at most 4 s, and only in
`local` mode. The server log shows the real delay of every sentence (`delay 1.7s`).

If the English is choppy or wrong at the cuts, try `--min-silence 0.35 --max-len 8`.

## Development

From a git checkout, `uv run --extra live live-translator` in `server/` starts the server (without `--extra live`:
voice only); models and your glossary
(`glossary.local.tsv`) then stay in `server/`. Load the extension unpacked from `extension/`.

To release, set the same version in `extension/manifest.json` and `server/pyproject.toml`, and push a tag `vX.Y.Z`.
A workflow then creates the GitHub release with the extension zip.

### Tests

`node --test tests/*.mjs` checks how subtitle files are read. To run a recording through the live translation without a
browser (needs `ffmpeg`, and a running server):

```sh
say -v Tingting -o zh.aiff "大家好，欢迎来到这节课。今天我们要学习如何画人物的头部。"
uv run test_client.py zh.aiff out.wav
afplay out.wav
```

## Limits

- **Live translation: Apple Silicon Macs only.** Speech recognition and translation run on MLX and on-screen text is read with Apple
  Vision, neither of which exists on Windows, Linux or Intel Macs. It was built and measured on an M1 Max with 32 GB;
  the models need about 7 GB of memory, and slower chips add delay.
- **Chrome (or another Chromium browser) only**, and the extension is loaded unpacked; it is not in the Chrome
  Web Store, so it does not update itself.
- **Chinese to English only.** The prompts, glossary and text detection are written for that pair.
- **Subtitles mode** can't read subtitles that are burnt into the picture, or that a player draws from a format of its own.
- **The picture delay** draws the video on a canvas, so it does not work on DRM-protected video (Netflix and the
  like), where the browser hides the frames. There the English is simply ~2 s behind the picture.
- **Only browser extensions may connect to the server.** It listens on `127.0.0.1` only and refuses WebSocket
  connections from web pages (checked by their `Origin`), so a site you visit can't use or reset it.
- **The extension only runs in the tab you start it in.** In other tabs it only notes the addresses of subtitle files. Its script is injected into that tab when you start (and
  into pages and frames that load there while translating), not into any other page you visit.

- Speech recognition still mishears now and then (喷枪 → 宽枪, 图层 → 涂层). The translator usually repairs them
  from context. Words that are in the glossary are heard far more reliably, so add the course's own
  vocabulary there. Qwen3-ASR and the translator get all of them; Whisper only the first ~150 characters.
- The voice is a generic Kokoro voice, not a clone of the teacher.
- Speech is detected with Silero VAD (~0.1 ms per 32 ms frame on the CPU). It ignores music, clicks and breathing, so
  intro music is not sent to speech recognition and sentences are cut at real pauses even with music underneath.
  Recognition still mishears a bit more when music is loud (Qwen3-ASR much less than Whisper). `--vad energy` switches back to the old loudness threshold, which treats
  music as speech.
- If the teacher talks for more than 5 s without a pause, the utterance is cut at the least speech-like moment of the
  last 3 s.

## License

MIT, see [LICENSE](LICENSE). The models it downloads have their own licences: Qwen3 and Qwen3-ASR (Apache-2.0),
Kokoro (Apache-2.0), Silero VAD (MIT), Whisper (MIT).
