"""Voice and live zh->en translation server for the browser extension. Two modes:

- subtitles: speaks English sentences the extension sends, with Kokoro TTS. Needs only the base install.
- live: the extension streams the tab's audio as 16 kHz mono int16 PCM. The server cuts it into
  utterances with Silero VAD, translates each one (Qwen3-ASR or Whisper on MLX transcribes the
  Chinese, an LLM translates it with the previous sentences as context) and speaks the English.
  Needs the `live` extra; its models are loaded when the live mode is first used.

Protocol (ws://127.0.0.1:8765/subtitles or /live; any other path means /live):
  client -> server  binary: int16 PCM, 16 kHz mono
                    text:   {"type": "flush"}   finish the current utterance now (video paused)
                            {"type": "reset"}   drop everything queued (seek / stop)
                            {"type": "config", "hold", "topic", "rate"}  wait for the rest of
                                unfinished phrases; what the video is about ("" = the server's
                                --topic); the playback speed of the video
                            {"type": "playlag", "sec"}  English waiting to be played in the browser
                            {"type": "frame", "id", "jpeg"}  video frame (base64) to read text from
                            {"type": "speak", "id", "text", "dur"}  subtitle mode: just synthesize this
                                English sentence (fit into "dur" seconds); answered with a "tts"
                                message carrying "cue": id, which the extension plays on time,
                                or with {"type": "cueFailed", "cue": id}
  server -> client  text:   {"type": "screen", "id", "items": [{"zh", "en", "box": [x, y, w, h]}], "retry"}
                            on-screen text of that frame, box in 0..1 of the frame
  server -> client  text:   {"type": "tts", "seq", "text", "sr", "src_dur", "tts_dur", "lag", "first"}
                            lag: seconds from the end of the Chinese piece until this was sent;
                            first: the first clause of that piece (used to sync the picture)
                    binary: float32 PCM at "sr", always sent right after its "tts" message
                    text:   {"type": "backlog", "sec"}  seconds of speech waiting to be translated or spoken
                    text:   {"type": "log", "msg"}
  server -> client  text:   {"type": "status", "state", "detail"}
                            the first message on every connection. state: "ready", "loading",
                            "missing" (the live extra is not installed) or "failed". Unless it is
                            ready, the server then closes the connection (code 1013) and the
                            client tries again later.
  /status?mode=subtitles|live only sends that status and closes; the popup uses it. Asking for
  the live mode starts loading its models.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import errno
import importlib.util
import json
import logging
import os
import re
import signal
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import numpy as np
import websockets

from . import setup

SR = 16_000
MAX_SPEED = 1.75  # of the voice; above this Kokoro starts to swallow words
FRAME = 512  # 32 ms, the chunk size Silero VAD expects at 16 kHz

log = logging.getLogger("translator")

# Whisper likes to invent these on music, silence or the end of a clip.
HALLUCINATIONS = re.compile(
    r"(thank(s| you) for watching|please subscribe|subscribe to|like and subscribe|"
    r"see you (next time|in the next)|amara\.org|subtitles by|transcribed by|"
    r"^\W*(you|bye|thank you|thanks)\W*$)",
    re.I,
)
ZH_HALLUCINATIONS = re.compile(
    r"(字幕|订阅|點贊|点赞|转发|打赏|谢谢观看|感谢观看|明镜|amara|以下是普通话)", re.I,
)
SENTENCE = re.compile(r"(?<=[.!?;])\s+")
CLAUSE = re.compile(r"(?<=[,:])\s+")


def speech_chunks(text: str, min_len: int = 25) -> list[str]:
    """Sentences, and long sentences split at commas, so the first words play sooner.
    Pieces shorter than `min_len` stay attached to their neighbour."""
    out = []
    for sentence in SENTENCE.split(text):
        if not sentence.strip():
            continue
        cur = ""
        for clause in CLAUSE.split(sentence):
            cur = f"{cur} {clause}".strip()
            if len(cur) >= min_len:
                out.append(cur)
                cur = ""
        if cur:
            if out and len(cur) < min_len and not SENTENCE.search(out[-1] + " "):
                out[-1] += " " + cur
            else:
                out.append(cur)
    return out
CJK = re.compile(r"[぀-ヿ㐀-鿿]")


@dataclass
class Segment:
    audio: np.ndarray  # float32, 16 kHz
    gen: int  # reset generation it belongs to
    t: float = 0.0  # when the speaker finished it (perf_counter), to log the real delay

    @property
    def dur(self) -> float:
        return len(self.audio) / SR


class SileroVAD:
    """Silero VAD v5 (ONNX): speech probability per 512-sample frame. Ignores music and noise."""

    CONTEXT = 64

    def __init__(self, path: Path):
        import onnxruntime as ort

        opts = ort.SessionOptions()
        opts.inter_op_num_threads = opts.intra_op_num_threads = 1
        self.sess = ort.InferenceSession(str(path), opts, providers=["CPUExecutionProvider"])
        self.sr = np.array(SR, np.int64)
        self.reset()

    def reset(self):
        self.state = np.zeros((2, 1, 128), np.float32)
        self.context = np.zeros(self.CONTEXT, np.float32)

    def __call__(self, frame: np.ndarray) -> float:
        x = np.concatenate([self.context, frame])[None, :]
        out, self.state = self.sess.run(None, {"input": x, "state": self.state, "sr": self.sr})
        self.context = frame[-self.CONTEXT:]
        return float(out[0, 0])


class Segmenter:
    """Cuts the stream into utterances at pauses, or at a maximum length.

    Speech detection is Silero VAD when given, else an energy threshold over an adaptive
    noise floor (treats music and clicks as speech)."""

    def __init__(self, vad: SileroVAD | None = None, min_silence=0.25, max_len=5.0, min_speech=0.35,
                 margin_db=9.0, on=0.5, off=0.35):
        self.vad = vad
        self.min_silence_frames = int(min_silence * SR / FRAME)
        self.max_frames = int(max_len * SR / FRAME)
        self.min_speech_frames = int(min_speech * SR / FRAME)
        self.margin_db = margin_db
        self.on, self.off = on, off  # Silero thresholds: start speech above `on`, end below `off`
        self.preroll = 10  # frames kept before speech starts (320 ms)
        self.noise_db = -60.0
        self.reset()

    def reset(self):
        self.buf = np.zeros(0, np.float32)
        self.frames: list[np.ndarray] = []
        self.scores: list[float] = []  # speech score per frame; the max-length cut goes to the lowest
        self.speech_frames = 0
        self.silence_run = 0
        self.active = False
        if self.vad:
            self.vad.reset()

    def push(self, pcm: np.ndarray) -> list[np.ndarray]:
        self.buf = np.concatenate([self.buf, pcm])
        out = []
        while len(self.buf) >= FRAME:
            frame, self.buf = self.buf[:FRAME], self.buf[FRAME:]
            seg = self._frame(frame)
            if seg is not None:
                out.append(seg)
        return out

    def _classify(self, frame: np.ndarray) -> tuple[bool, float]:
        if self.vad:
            p = self.vad(frame)
            return p > (self.off if self.active else self.on), p
        db = 20 * np.log10(np.sqrt(np.mean(frame**2)) + 1e-9)
        # Noise floor follows quiet frames fast and loud frames slowly.
        rate = 0.05 if db < self.noise_db else 0.002
        self.noise_db += rate * (db - self.noise_db)
        return db > max(self.noise_db + self.margin_db, -50.0), db

    def _frame(self, frame: np.ndarray):
        is_speech, score = self._classify(frame)
        self.frames.append(frame)
        self.scores.append(score)

        if not self.active:
            if is_speech:
                self.active = True
                self.speech_frames = 1
                self.silence_run = 0
            else:
                del self.frames[: -self.preroll]
                del self.scores[: -self.preroll]
            return None

        if is_speech:
            self.speech_frames += 1
            self.silence_run = 0
        else:
            self.silence_run += 1

        if self.silence_run >= self.min_silence_frames:
            keep = len(self.frames) - self.silence_run + 5  # keep 160 ms of tail
            return self._emit(keep, at_pause=True)
        if len(self.frames) >= self.max_frames:
            # Too long without a pause: cut at the least speech-like point of the last 3 s.
            look = int(3.0 * SR / FRAME)
            tail = self.scores[-look:]
            cut = len(self.frames) - look + int(np.argmin(tail)) + 1
            return self._emit(cut, at_pause=False)
        return None

    def _emit(self, n: int, at_pause: bool):
        frames, rest = self.frames[:n], self.frames[n:]
        speech = self.speech_frames
        cut_in_speech = not at_pause
        if cut_in_speech:  # max-length cut: the remainder is speech, keep collecting it
            self.frames, self.scores = rest, self.scores[n:]
            self.speech_frames = len(rest)
        else:  # cut at a pause: go back to waiting, keep only the pre-roll
            self.frames = rest[-self.preroll:]
            self.scores = self.scores[n:][-self.preroll:]
            self.speech_frames = 0
        self.silence_run = 0
        self.active = cut_in_speech
        if speech < self.min_speech_frames:
            return None
        return np.concatenate(frames)

    def flush(self):
        if self.active and self.speech_frames >= self.min_speech_frames:
            seg = np.concatenate(self.frames)
        else:
            seg = None
        self.reset()
        return seg



class Engine:
    """All model work runs on one dedicated thread (MLX streams are per thread)."""

    def __init__(self, args, report=log.info):
        self.args = args
        self.report = report  # called with what is being loaded, for the log and the popup
        self.pool = ThreadPoolExecutor(1, thread_name_prefix="models")
        # Kokoro runs on the CPU (ONNX), so it can synthesize while MLX transcribes the next utterance.
        self.tts_pool = ThreadPoolExecutor(1, thread_name_prefix="tts")
        # Apple Vision text recognition for on-screen text (Neural Engine, own thread).
        self.ocr_pool = ThreadPoolExecutor(1, thread_name_prefix="ocr")
        self.screen_cache: dict[str, str] = {}  # on-screen Chinese -> English
        self.topic = args.topic
        self.llm = None
        self.live_state, self.live_detail = "off", ""  # off, loading, ready, missing, failed
        self.tts_pool.submit(self._load_voice).result()
        log.info("voice ready")

    def _load_voice(self):
        import onnxruntime as ort
        from kokoro_onnx import Kokoro

        a = self.args
        setup.fetch_files(a.models_dir, setup.VOICE_FILES, self.report)
        self.report("Loading the voice")
        # Kokoro on the CPU. Capping it at 8 threads keeps it on the performance cores
        # (~0.5 s per clause instead of ~0.6 s on an M1 Max). CoreML is no faster, and
        # forcing it onto the GPU crashes Apple's graph compiler.
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = min(8, os.cpu_count() or 8)
        # Threads that busy-wait for each other make it 1.5x slower or worse on a Mac that is doing other work.
        opts.add_session_config_entry("session.intra_op.allow_spinning", "0")
        session = ort.InferenceSession(str(a.models_dir / "kokoro-v1.0.onnx"), opts,
                                       providers=["CPUExecutionProvider"])
        self.tts = Kokoro.from_session(session, str(a.models_dir / "voices-v1.0.bin"))
        self._speak("Ready.", 1.0)

    def start_live(self):
        """Loads the speech recognition and translation models, unless that was already tried."""
        if self.live_state != "off":
            return
        if any(importlib.util.find_spec(m) is None for m in ("mlx_lm", "mlx_audio", "mlx_whisper", "Vision")):
            self.live_state = "missing"
            self.live_detail = "Live translation is not installed"
            log.warning("%s. To add it: %s", self.live_detail, setup.LIVE_INSTALL)
            return
        self.live_state = "loading"
        self._live_report("Loading live translation")
        self.pool.submit(self._try_load_live)

    def _live_report(self, detail: str):
        self.live_detail = detail
        log.info("%s", detail)

    def _try_load_live(self):
        try:
            self._load_live()
        except Exception as e:
            self.live_state = "failed"
            self.live_detail = str(e) if isinstance(e, setup.SetupError) else \
                f"Live translation could not be loaded ({e}). Start the server again to retry"
            log.error("%s", self.live_detail, exc_info=not isinstance(e, setup.SetupError))
            return
        self.live_state, self.live_detail = "ready", ""
        log.info("live translation ready (translator: %s)", self.args.translator)

    def _load_live(self):
        a = self.args
        setup.check_mac(a.translator == "local")
        repos = {"local": [a.asr_model, a.llm], "claude": [a.asr_model],
                 "whisper": [a.whisper_translate_model]}[a.translator]
        setup.check_disk(a.models_dir, setup.FILES, repos)
        setup.fetch_files(a.models_dir, setup.LIVE_FILES, self._live_report)
        self.glossary = load_glossary(a.glossary)
        # Whisper only reads the last ~220 prompt tokens, so keep the vocabulary list short.
        vocab = ""
        for zh in self.glossary:
            if len(vocab) + len(zh) > 150:
                break
            vocab += zh + "、"
        self.asr_prompt = "以下是普通话的课程讲解。常用词：" + vocab.rstrip("、") + "。" if vocab else "以下是普通话的课程讲解。"
        log.info("glossary: %d terms", len(self.glossary))
        self.new_vad()  # fail now, not on the first connection, if the model is broken
        llm = None
        if a.translator == "whisper":
            self.whisper_repo = a.whisper_translate_model
        else:
            self.whisper_repo = a.asr_model
            if a.translator == "local":
                from .translators import LocalTranslator
                self._live_report(self._loading("translation model", a.llm))
                llm = LocalTranslator(a.llm, self.topic, self.glossary)
            else:
                from .translators import ClaudeTranslator
                llm = ClaudeTranslator(a.claude_model, self.topic, self.glossary)
        self.qwen_asr = None
        if a.translator != "whisper" and "qwen3-asr" in a.asr_model.lower():
            from mlx_audio.stt.utils import load as load_stt
            self._live_report(self._loading("speech recognition", a.asr_model))
            self.qwen_asr = load_stt(a.asr_model)
            self.hotwords = list(self.glossary)
            self._transcribe(np.zeros(SR, np.float32))
        else:
            self._live_report(self._loading("speech recognition", self.whisper_repo))
            self._whisper(np.zeros(SR, np.float32), "transcribe", None)
        if a.translator == "local":
            llm("你好")
            llm.reset()
        if llm:
            llm.set_topic(self.topic)  # it may have changed while loading
        self.llm = llm

    @staticmethod
    def _loading(what: str, repo: str) -> str:
        if setup.cached(repo):
            return f"Loading the {what}"
        size = setup.REPO_SIZES.get(repo)
        return f"Downloading the {what} ({f'{size / setup.GB:.1f} GB, ' if size else ''}first start only)"

    def set_topic(self, topic: str):
        """What the video is about, as entered in the popup; "" falls back to --topic."""
        topic = topic or self.args.topic
        if topic == self.topic:
            return
        self.topic = topic
        self.screen_cache.clear()
        if self.llm:
            self.llm.set_topic(topic)
        log.info("topic: %s", topic or "(none)")

    def new_vad(self) -> SileroVAD | None:
        """One VAD per connection: Silero keeps a recurrent state."""
        if self.args.vad == "energy":
            return None
        return SileroVAD(self.args.models_dir / "silero_vad.onnx")

    async def run(self, fn, *args):
        return await asyncio.get_running_loop().run_in_executor(self.pool, fn, *args)

    async def read_screen(self, jpeg: bytes) -> list[dict]:
        from .screen import read_text
        return await asyncio.get_running_loop().run_in_executor(self.ocr_pool, read_text, jpeg)

    async def speak(self, text: str, speed: float):
        return await asyncio.get_running_loop().run_in_executor(self.tts_pool, self._speak, text, speed)

    def reset(self):
        self.last_zh = ""
        self.pending_zh = ""
        if self.llm:
            self.llm.reset()

    last_zh = ""
    pending_zh = ""  # unfinished phrase waiting to be joined with the next piece

    def _whisper(self, audio, task, prompt):
        import mlx_whisper

        res = mlx_whisper.transcribe(
            audio,
            path_or_hf_repo=self.whisper_repo,
            task=task,
            language="zh",
            temperature=0.0,
            condition_on_previous_text=False,
            no_speech_threshold=0.6,
            compression_ratio_threshold=2.2,
            initial_prompt=prompt,
            verbose=None,
        )
        parts = []
        for s in res.get("segments", []):
            if s.get("no_speech_prob", 0) > 0.6 and s.get("avg_logprob", 0) < -0.8:
                continue
            parts.append(s["text"].strip())
        return " ".join(p for p in parts if p).strip()

    def _transcribe(self, audio: np.ndarray) -> str:
        """Chinese text for one piece. The glossary goes in as vocabulary, so the course's
        terms (正片叠底, 明暗交界线, ...) are heard correctly."""
        if self.qwen_asr is not None:
            # Qwen3-ASR: ~0.15 s per piece, more robust to background music than Whisper.
            return self.qwen_asr.generate(audio, language="zh", hotwords=self.hotwords).text.strip()
        # Prompting Whisper with the previous sentence keeps names and terms consistent and
        # nudges it to simplified characters with punctuation.
        prompt = self.asr_prompt + (self.last_zh + self.pending_zh)[-60:]
        return self._whisper(audio, "transcribe", prompt)

    def _translate(self, audio: np.ndarray, hold: bool = True) -> tuple[str, str]:
        """Returns (chinese transcript or "", english). English is "" while the piece is
        held back as an unfinished phrase (see `pending_zh`)."""
        if self.llm is None:
            en = self._whisper(audio, "translate", None)
            if not en or HALLUCINATIONS.search(en) or CJK.search(en):
                return "", ""
            return "", en
        zh = self._transcribe(audio)
        if not zh or ZH_HALLUCINATIONS.search(zh) or not CJK.search(zh) or "常用词" in zh:
            return zh, ""
        # An unfinished phrase waits for the next piece; at most once, so nothing waits long.
        text = self.pending_zh + zh
        if hold and not self.pending_zh and hasattr(self.llm, "unfinished") and self.llm.unfinished(text):
            self.pending_zh = text
            return zh, ""
        self.pending_zh = ""
        en = self.llm(text)
        self.last_zh = text
        return text, en

    def _translate_pending(self) -> tuple[str, str]:
        """The speaker stopped after an unfinished phrase: translate it as it is."""
        text, self.pending_zh = self.pending_zh, ""
        if not text:
            return "", ""
        self.last_zh = text
        return text, self.llm(text)

    def _speak(self, text: str, speed: float) -> tuple[np.ndarray, int]:
        samples, sr = self.tts.create(text, voice=self.args.voice, speed=speed, lang="en-us")
        return samples.astype(np.float32), sr


def load_glossary(path: Path) -> dict[str, str]:
    out = {}
    if not path.exists():
        return out
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip() or line.startswith("#") or "\t" not in line:
            continue
        zh, en = line.split("\t", 1)
        out[zh.strip()] = en.strip()
    return out


HOLD_MAX = 4.0  # seconds an unfinished phrase may wait for the rest before it is translated as it is
MERGE_MAX = 15.0  # seconds; queued utterances are joined up to this length when the translation falls behind
GAP = np.zeros(int(0.2 * SR), np.float32)


async def repeat(step):
    """Runs step() for the whole connection. One item that fails is logged and skipped, so a
    single odd sentence cannot silence everything after it."""
    while True:
        try:
            await step()
        except websockets.ConnectionClosed:
            return
        except Exception:
            log.exception("skipped after an error")


async def handle(ws, engine: Engine, live: bool):
    seg = Segmenter(engine.new_vad() if live else None, min_silence=engine.args.min_silence,
                    max_len=engine.args.max_len)
    queue: asyncio.Queue[Segment] = asyncio.Queue()
    speech: asyncio.Queue[tuple[int, str, float, float]] = asyncio.Queue()  # (gen, text, speed, src_dur)
    gen = 0
    seq = 0
    hold = False  # set by the extension ("Wait for the rest of unfinished phrases")
    rate = 1.0  # playback speed of the video: the English has to be as much faster
    play_lag = 0.0  # seconds of English waiting to be played in the browser (reported each second)
    log.info("client connected (%s)", "live" if live else "subtitles")
    if live:
        await engine.run(engine.reset)

    def backlog() -> float:
        """Seconds of Chinese waiting to be translated plus English waiting to be synthesized."""
        return sum(s.dur for s in queue._queue if s.gen == gen) + \
            sum(len(s[1]) / 15.0 / s[2] for s in speech._queue if s[0] == gen)

    async def report_backlog():
        try:
            await ws.send(json.dumps({"type": "backlog", "sec": round(backlog(), 1)}))
        except websockets.ConnectionClosed:
            pass

    async def next_piece() -> Segment | None:
        """The next utterance, or None when a held-back phrase should be translated as it is
        (the speaker went quiet for 0.8 s, or the rest did not arrive within HOLD_MAX)."""
        if not engine.pending_zh:
            return await queue.get()
        held = time.perf_counter()
        while True:
            try:
                return await asyncio.wait_for(queue.get(), 0.2)
            except asyncio.TimeoutError:
                waited = time.perf_counter() - held
                if (not seg.active and waited > 0.8) or waited > HOLD_MAX:
                    return None

    speech_idle = True  # translator is waiting for speech (screen text may use the LLM now)

    held_dur = 0.0  # seconds of audio behind the held-back phrase
    held_t = 0.0  # when the held-back phrase ended

    async def translator():
        nonlocal speech_idle, held_dur, held_t
        speech_idle = True
        item = await next_piece()
        speech_idle = False
        if item is not None and item.gen != gen:
            return
        t0 = time.perf_counter()
        merged = 0
        if item is None:
            g, dur, t_end = gen, held_dur, held_t
            zh, text = await engine.run(engine._translate_pending)
            log.info("   zh (held, speaker paused): %s", zh)
        else:
            # Behind? Join the waiting utterances into one: fewer model calls, and the
            # translator sees whole sentences instead of fragments.
            parts, merged = [item.audio], 1
            while not queue.empty() and queue._queue[0].gen == gen and \
                    sum(len(p) for p in parts) / SR + queue._queue[0].dur <= MERGE_MAX:
                last = queue.get_nowait()
                parts += [GAP, last.audio]
                merged += 1
            if merged > 1:
                item = Segment(np.concatenate(parts), item.gen, last.t)
            await report_backlog()
            g, dur = item.gen, item.dur + held_dur
            t_end = held_t if held_dur else item.t
            zh, text = await engine.run(engine._translate, item.audio, hold)
            if zh:
                log.info("   zh: %s", zh)
            if engine.pending_zh:
                held_dur, held_t = dur, t_end
                log.info("  (unfinished phrase, waiting for the rest)")
                return
        held_dur = 0.0
        dt = time.perf_counter() - t0
        if not text or g != gen:
            log.info("  (%.1fs audio -> nothing, %.2fs)", dur, dt)
            return
        # Kokoro speaks ~14 chars/s at speed 1. Speed up so the English fits the Chinese
        # piece, but at most 1.2x: faster sounds rushed, and the delayed picture absorbs a
        # little extra length. Only when English piles up (more than 2 s waiting in the
        # browser, or pieces queued here) does it go up to 1.6x.
        need = len(text) / 14.0 / max(dur, 0.5)
        behind = max(0.0, play_lag - 2.0) * 0.1 + 0.08 * (queue.qsize() + speech.qsize())
        speed = float(np.clip(min(need, 1.2 * max(rate, 1.0)) + behind, 1.0, 1.6 if rate <= 1 else MAX_SPEED))
        log.info("  %.1fs zh (%d part%s) translated in %.2fs | %s",
                 dur, merged, "" if merged == 1 else "s", dt, text)
        # Speak clause by clause so the first one plays while the rest is synthesized.
        for i, chunk in enumerate(c for c in speech_chunks(text) if re.search(r"\w", c)):
            speech.put_nowait((g, chunk, speed, dur, t_end, i == 0))

    async def speaker():
        nonlocal seq
        g, sentence, speed, src_dur, t_end, first = await speech.get()
        if g != gen:
            return
        t0 = time.perf_counter()
        audio, sr = await engine.speak(sentence, speed)
        if g != gen:
            return
        seq += 1
        tts_dur = len(audio) / sr
        now = time.perf_counter()
        # delay: from the end of the Chinese to this English leaving the server. The
        # browser then plays it right away unless earlier English is still playing.
        log.info("#%d %.1fs en (x%.2f) tts %.2fs delay %.1fs | %s",
                 seq, tts_dur, speed, now - t0, now - t_end, sentence)
        await ws.send(json.dumps({
            "type": "tts", "seq": seq, "text": sentence, "sr": sr,
            "src_dur": round(src_dur, 2), "tts_dur": round(tts_dur, 2),
            "lag": round(now - t_end, 2), "first": first,
        }))
        await ws.send(audio.tobytes())

    frame_box: list = [None]  # newest frame waiting for text recognition (older ones are dropped)
    frame_ready = asyncio.Event()

    cues: asyncio.Queue = asyncio.Queue()  # subtitle sentences to synthesize: (id, text, dur)

    async def cue_speaker():
        """Subtitle mode: the video's own English subtitles are spoken, nothing is translated."""
        cid, text, dur = await cues.get()
        speed = float(np.clip(len(text) / 15.0 / max(dur, 0.5), 1.0, MAX_SPEED))
        t0 = time.perf_counter()
        try:
            audio, sr = await engine.speak(text, speed)
        except Exception as e:  # e.g. a line without any words, such as "♪"
            log.warning("cue %s cannot be spoken: %s | %s", cid, e, text)
            await ws.send(json.dumps({"type": "cueFailed", "cue": cid}))
            return
        log.info("cue %s %.1fs -> %.1fs en (x%.2f) tts %.2fs | %s",
                 cid, dur, len(audio) / sr, speed, time.perf_counter() - t0, text)
        await ws.send(json.dumps({"type": "tts", "cue": cid, "text": text, "sr": sr,
                                  "tts_dur": round(len(audio) / sr, 2)}))
        await ws.send(audio.tobytes())

    async def screen_reader():
        """On-screen text: read it (Apple Vision), translate new lines (cached), send boxes.
        Translation waits while speech is being translated, in batches of 4, so the voice
        keeps priority."""
        await frame_ready.wait()
        frame_ready.clear()
        fid, jpeg = frame_box[0]
        can_translate = hasattr(engine.llm, "translate_lines")
        if not can_translate:  # "retry": send the picture again, the model is still loading
            await ws.send(json.dumps({"type": "screen", "id": fid, "items": [],
                                      "retry": engine.live_state == "loading"}))
            return
        t0 = time.perf_counter()
        items = await engine.read_screen(jpeg)
        t1 = time.perf_counter()
        todo = list(dict.fromkeys(i["zh"] for i in items if i["zh"] not in engine.screen_cache))
        for k in range(0, len(todo), 4):
            for _ in range(30):  # up to 3 s
                if speech_idle and queue.empty():
                    break
                await asyncio.sleep(0.1)
            batch = todo[k:k + 4]
            for zh, en in zip(batch, await engine.run(engine.llm.translate_lines, batch)):
                engine.screen_cache[zh] = en
        out = [{**i, "en": engine.screen_cache.get(i["zh"], "")} for i in items]
        out = [i for i in out if i["en"]]
        if todo:
            log.info("screen: %d lines (%d new) read %.2fs, translated %.2fs | %s", len(items), len(todo),
                     t1 - t0, time.perf_counter() - t1, " / ".join(f"{i['zh']} = {i['en']}" for i in out)[:300])
        await ws.send(json.dumps({"type": "screen", "id": fid, "items": out}))

    def reporting(step):
        """The extension pauses the video while there is a backlog, so it has to hear about the
        end of it even if the last piece failed."""
        async def run():
            try:
                await step()
            finally:
                await report_backlog()
        return run

    steps = [screen_reader, cue_speaker] + ([reporting(translator), reporting(speaker)] if live else [])
    tasks = [asyncio.create_task(repeat(step)) for step in steps]
    try:
        async for msg in ws:
            if isinstance(msg, bytes):
                if not live:
                    continue
                pcm = np.frombuffer(msg[:len(msg) // 2 * 2], dtype=np.int16).astype(np.float32) / 32768.0
                for audio in seg.push(pcm):
                    queue.put_nowait(Segment(audio, gen, time.perf_counter() - engine.args.min_silence))
                    if queue.qsize() > 1:
                        await report_backlog()
                continue
            try:
                data = json.loads(msg)
                if data.get("type") == "flush":
                    audio = seg.flush()
                    if audio is not None:
                        queue.put_nowait(Segment(audio, gen, time.perf_counter() - engine.args.min_silence))
                elif data.get("type") == "config":
                    hold = bool(data.get("hold", False))
                    rate = min(4.0, max(0.25, float(data.get("rate") or 1.0)))
                    # A pause in the speech is shorter when the video plays faster.
                    seg.min_silence_frames = max(3, int(engine.args.min_silence / max(rate, 1.0) * SR / FRAME))
                    log.info("hold unfinished phrases: %s, video speed: %g", hold, rate)
                    topic = " ".join(str(data.get("topic") or "").split())[:200]
                    if engine.llm:
                        await engine.run(engine.set_topic, topic)
                    else:  # not on the model thread: it may be busy loading for minutes
                        engine.set_topic(topic)
                elif data.get("type") == "speak":
                    cues.put_nowait((data.get("id"), str(data.get("text", "")), float(data.get("dur") or 3.0)))
                elif data.get("type") == "frame":
                    engine.start_live()  # on-screen text in subtitle mode needs the translation model
                    frame_box[0] = (data.get("id"), base64.b64decode(data["jpeg"]))
                    frame_ready.set()
                elif data.get("type") == "playlag":
                    play_lag = float(data.get("sec", 0.0))
                elif data.get("type") == "reset":
                    gen += 1
                    seg.reset()
                    if live:
                        await engine.run(engine.reset)
                    for q in (queue, speech, cues):
                        while not q.empty():
                            q.get_nowait()
                    await report_backlog()
                    log.info("reset")
            except (ValueError, TypeError, KeyError, AttributeError) as e:  # not worth losing the connection
                log.warning("ignored a malformed message: %r", e)
    except websockets.ConnectionClosed:
        pass
    finally:
        for t in tasks:
            t.cancel()
        log.info("client disconnected")


class Server:
    """Listens from the first second, so the popup can show what is still loading."""

    def __init__(self, args):
        self.args = args
        self.engine: Engine | None = None
        self.detail = "Starting"

    def report(self, detail: str):  # called from the model thread
        self.detail = detail
        log.info("%s", detail)

    def status(self, live: bool) -> tuple[str, str]:
        engine = self.engine
        if engine is None:
            return "loading", self.detail
        if not live:
            return "ready", ""
        engine.start_live()
        return engine.live_state, engine.live_detail

    async def on_connect(self, ws):
        url = urlsplit(ws.request.path)
        probe = url.path == "/status"
        mode = parse_qs(url.query).get("mode", ["live"])[0] if probe else url.path.strip("/")
        live = mode != "subtitles"
        state, detail = self.status(live)
        try:
            await ws.send(json.dumps({"type": "status", "state": state, "detail": detail}))
            if probe:
                return
            if state != "ready":
                await ws.close(1013, "not ready")
                return
        except websockets.ConnectionClosed:
            return
        await handle(ws, self.engine, live)

    async def run(self):
        # Any web page open in the browser can reach a localhost WebSocket, so only extensions
        # (and clients that send no Origin, like test_client.py) may connect. 16 MiB fits a 4K frame.
        origins = [re.compile(r"chrome-extension://[a-p]{32}"), None]
        try:
            server = await websockets.serve(self.on_connect, "127.0.0.1", self.args.port,
                                            origins=origins, max_size=16 * 2**20)
        except OSError as e:
            if e.errno != errno.EADDRINUSE:
                raise
            raise setup.SetupError(f"Port {self.args.port} is in use. Is Live Translator already running?") from e
        # Exit at once: a normal shutdown would wait for a model download or load to finish.
        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                asyncio.get_running_loop().add_signal_handler(sig, os._exit, 0)
            except NotImplementedError:  # Windows
                signal.signal(sig, lambda *_: os._exit(0))
        async with server:
            self.engine = await asyncio.to_thread(Engine, self.args, self.report)
            log.info("Ready on ws://127.0.0.1:%d. Click the extension in Chrome to start; "
                     "Ctrl+C here stops the server.", self.args.port)
            await asyncio.Future()


def parse_args():
    ap = argparse.ArgumentParser(prog="live-translator", description="Live Chinese-to-English speech "
                                 "translation server for the Live Translator browser extension.")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--translator", choices=["local", "claude", "whisper"], default="local",
                    help="local: Qwen3-ASR (or Whisper) transcribes, Qwen3 (MLX) translates. claude: the "
                         "same speech recognition, Claude translates (needs ANTHROPIC_API_KEY). whisper: "
                         "Whisper translates directly (fastest, worst grammar).")
    ap.add_argument("--topic", default="",
                    help="What the videos are about, helps the translator pick the right terms. The topic "
                         "entered in the extension's popup wins over this one.")
    ap.add_argument("--glossary", default=str(setup.USER_GLOSSARY),
                    help="Tab-separated Chinese/English terms for the speech recognition and the translator, "
                         "or 'art' for the included digital painting glossary (default: %(default)s, if it exists).")
    ap.add_argument("--asr-model", default="mlx-community/Qwen3-ASR-0.6B-8bit",
                    help="Speech recognition: a Qwen3-ASR model (mlx-audio) or an MLX Whisper model, "
                         "e.g. mlx-community/Qwen3-ASR-1.7B-8bit or mlx-community/whisper-large-v3-turbo.")
    ap.add_argument("--llm", default="mlx-community/Qwen3-8B-4bit")
    ap.add_argument("--claude-model", default="claude-opus-5-5")
    ap.add_argument("--whisper-translate-model", default="mlx-community/whisper-large-v3-mlx",
                    help="Used with --translator whisper. *-turbo models cannot translate.")
    ap.add_argument("--voice", default="af_heart", help="Kokoro voice, e.g. af_heart, am_michael, bf_emma")
    ap.add_argument("--models-dir", "--kokoro-dir", type=Path, default=setup.MODELS_DIR,
                    help="Folder for the voice and speech detection files (default: %(default)s).")
    ap.add_argument("--min-silence", type=float, default=0.25,
                    help="Seconds of pause that end a piece. Shorter: speech starts sooner, more fragments.")
    ap.add_argument("--max-len", type=float, default=5.0,
                    help="Longest piece in seconds when the speaker does not pause.")
    ap.add_argument("--vad", choices=["silero", "energy"], default="silero",
                    help="silero: neural speech detector, ignores music and noise. energy: loudness threshold.")
    args = ap.parse_args()
    if args.glossary == "art":
        args.glossary = setup.ART_GLOSSARY
    else:
        args.glossary = Path(args.glossary).expanduser()
        if args.glossary != setup.USER_GLOSSARY and not args.glossary.exists():
            ap.error(f"glossary not found: {args.glossary}")
    return args


def cli():
    args = parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", datefmt="%H:%M:%S")
    for noisy in ("httpx", "httpx2", "websockets"):
        logging.getLogger(noisy).setLevel(logging.WARNING)
    try:
        setup.check_disk(args.models_dir, setup.VOICE_FILES, [])
        asyncio.run(Server(args).run())
    except setup.SetupError as e:
        sys.exit(f"Error: {e}")
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    cli()
