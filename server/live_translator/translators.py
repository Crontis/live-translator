"""Chinese text -> English text translators used after Whisper transcription.

Each translator sees the last few (Chinese, English) pairs, so it can fix speech
recognition errors from context, keep terminology consistent and continue sentences
that the VAD cut in half.
"""

from __future__ import annotations

import logging
import re
from collections import deque

log = logging.getLogger("translator")

SYSTEM = """You are the live dubbing translator for an online video, often a course. The teacher speaks \
Chinese; you turn each new piece of their speech into natural, fluent spoken English that a \
voice actor will read aloud immediately.

Rules:
- The Chinese comes from automatic speech recognition. It has no reliable punctuation and \
may contain wrong homophones; infer what the teacher meant from context.
- A piece can be an incomplete sentence. Translate it so it continues the previous English \
naturally; do not repeat what was already translated.
- Write the way a native English teacher would say it: clear grammar, short sentences, \
no word-for-word translation. Use the standard English terms of the field.
- Use the usual English names of the tools, menus and concepts of the course topic, and the \
required terms when given.
- Drop pure filler (嗯, 啊, 那个, 就是说, 对吧) unless it carries meaning.
- Output only the English for the new piece. No quotes, notes, Chinese, or explanations. \
If the piece contains nothing worth saying, output nothing."""


def build_prompt(topic: str, glossary: dict, history: deque, zh: str) -> str:
    parts = []
    if topic:
        parts.append(f"Course topic: {topic}")
    terms = [f"{k} = {v}" for k, v in glossary.items() if k in zh]
    if terms:
        parts.append("Required terms (use these English words):\n" + "\n".join(terms))
    if history:
        parts.append("Previous speech and your translations:")
        parts.extend(f"ZH: {h_zh}\nEN: {h_en}" for h_zh, h_en in history)
    parts.append(f"New piece to translate:\nZH: {zh}")
    return "\n\n".join(parts)


def build_turn(glossary: dict, zh: str) -> str:
    terms = [f"{k} = {v}" for k, v in glossary.items() if k in zh]
    head = "Required terms (use these English words):\n" + "\n".join(terms) + "\n\n" if terms else ""
    return f"{head}New piece to translate:\nZH: {zh}"


CHECK = """You check pieces of live Chinese speech that were cut at short pauses. Answer CUT if the piece \
stops in the middle of a phrase, so its meaning depends on words that have not been said yet: a \
preposition or 把 with its object but no verb yet (在…的, 把…, 用…给…), or a dangling 的/和/在. \
Answer OK if it can be understood on its own, even if it is short or the speaker continues after it. \
Answer with one word: CUT or OK.

Examples:
然后在衣服的褶皱 -> CUT
我们把背景 -> CUT
先用软笔刷在 -> CUT
这里再加一点反光 -> OK
颜色不要太灰 -> OK
接下来画眼睛 -> OK"""


SCREEN = """You translate Chinese text that appears on screen in a video{topic}: \
software menus and panel names, titles, slide text and handwritten notes. Translate each numbered \
line into concise English, the way it would appear in the English version of the software or \
slides (e.g. 图层 -> Layers, 不透明度 -> Opacity, 滤镜 -> Filter, 文件 编辑 -> File Edit). Keep it \
about as short as the Chinese. Keep numbers, percentages and Latin text unchanged. Use the required \
terms when given. Answer with the same numbered lines and nothing else."""


class LocalTranslator:
    """Qwen3 via mlx-lm, fully local. Must be created and called from one thread.

    The context is a real chat (one user/assistant turn per piece) and the model's KV cache
    is kept between calls, so each call only reads the new turn instead of the whole prompt
    (~0.1 s instead of 1-1.6 s). The history grows to `max_turns` and is then cut back to
    `keep_turns`, which costs one full re-read every few pieces."""

    def __init__(self, repo: str, topic: str, glossary: dict, max_turns: int = 8, keep_turns: int = 3):
        from mlx_lm import load

        log.info("loading translation LLM %s", repo)
        self.model, self.tok = load(repo)
        self.set_topic(topic)
        self.glossary = glossary
        self.max_turns, self.keep_turns = max_turns, keep_turns
        self.history: list[tuple[str, str]] = []  # (user turn, english)
        self.cache = None
        self.cached: list[int] = []  # tokens whose keys/values are in self.cache

    def set_topic(self, topic: str):
        self.topic = topic
        self.system = SYSTEM + (f"\n\nCourse topic: {topic}" if topic else "")
        self.screen_kv = None  # holds the on-screen text instructions, which name the topic

    def _messages(self, turn: str) -> list[dict]:
        msgs = [{"role": "system", "content": self.system}]
        for user, en in self.history:
            msgs += [{"role": "user", "content": user}, {"role": "assistant", "content": en}]
        return msgs + [{"role": "user", "content": turn}]

    def __call__(self, zh: str) -> str:
        from mlx_lm import stream_generate
        from mlx_lm.models.cache import make_prompt_cache, trim_prompt_cache

        if len(self.history) >= self.max_turns:
            self.history = self.history[-self.keep_turns:]
        turn = build_turn(self.glossary, zh)
        tokens = self.tok.apply_chat_template(
            self._messages(turn), add_generation_prompt=True, tokenize=True, enable_thinking=False,
        )
        if hasattr(tokens, "input_ids"):
            tokens = tokens["input_ids"]
        tokens = list(tokens)

        # Reuse the cache for the part of the prompt it already holds.
        if self.cache is None:
            self.cache, self.cached = make_prompt_cache(self.model), []
        common = 0
        for a, b in zip(self.cached, tokens):
            if a != b:
                break
            common += 1
        common = min(common, len(tokens) - 1)  # at least one new token must be fed
        trim_prompt_cache(self.cache, len(self.cached) - common)

        out, generated = "", []
        for r in stream_generate(self.model, self.tok, prompt=tokens[common:], max_tokens=200,
                                 prompt_cache=self.cache):
            out += r.text
            generated.append(r.token)
        # mlx-lm may or may not have fed the final token(s) back; trust the cache's own length.
        full = tokens + generated
        offset = self.cache[0].offset
        if offset > len(full):
            trim_prompt_cache(self.cache, offset - len(full))
            offset = len(full)
        self.cached = full[:offset]
        log.debug("llm: reused %d of %d prompt tokens", common, len(tokens))
        self.last_reused = (common, len(tokens))

        en = clean(out)
        self.history.append((turn, en))
        return en

    def unfinished(self, zh: str) -> bool:
        """True if `zh` stops mid-phrase (e.g. 接着在明暗交界线) and should wait for the rest.
        Uses its own KV cache holding the fixed instructions, so a check costs ~0.1 s."""
        import mlx.core as mx
        from mlx_lm.models.cache import make_prompt_cache, trim_prompt_cache

        zh = re.sub(r"[。，,.!?！？]+$", "", zh)  # Whisper's full stop says nothing about the speaker
        tokens = list(self.tok.apply_chat_template(
            [{"role": "system", "content": CHECK}, {"role": "user", "content": zh}],
            add_generation_prompt=True, tokenize=True, enable_thinking=False,
        ))
        if getattr(self, "check_cache", None) is None:
            # Read the fixed instructions once; every check then starts from this point.
            self.check_prefix = tokens.index(self.tok.convert_tokens_to_ids("<|im_start|>"), 1)
            self.check_cache = make_prompt_cache(self.model)
            self.model(mx.array(tokens[:self.check_prefix])[None], cache=self.check_cache)
            mx.eval([c.state for c in self.check_cache])
        trim_prompt_cache(self.check_cache, self.check_cache[0].offset - self.check_prefix)
        logits = self.model(mx.array(tokens[self.check_prefix:])[None], cache=self.check_cache)
        answer = self.tok.decode([int(mx.argmax(logits[0, -1]))]).strip().upper()
        return answer.startswith("C")  # "CUT" starts with the token "C"; "OK" is one token

    def translate_lines(self, lines: list[str]) -> list[str]:
        """Short on-screen texts (menus, titles, notes) -> concise English, one per line.
        The fixed instructions stay in their own KV cache, so a call costs ~0.2-0.5 s."""
        from mlx_lm import stream_generate
        from mlx_lm.models.cache import make_prompt_cache, trim_prompt_cache

        terms = [f"{k} = {v}" for k, v in self.glossary.items() if any(k in l for l in lines)]
        user = ("Required terms:\n" + "\n".join(terms) + "\n\n" if terms else "") + \
            "\n".join(f"{i + 1}. {l}" for i, l in enumerate(lines))
        system = SCREEN.format(topic=f" about {self.topic}" if self.topic else "")
        tokens = list(self.tok.apply_chat_template(
            [{"role": "system", "content": system}, {"role": "user", "content": user}],
            add_generation_prompt=True, tokenize=True, enable_thinking=False,
        ))
        if self.screen_kv is None:
            self.screen_prefix = tokens.index(self.tok.convert_tokens_to_ids("<|im_start|>"), 1)
            self.screen_kv = make_prompt_cache(self.model)
        else:  # keep only the instructions from the last call
            trim_prompt_cache(self.screen_kv, self.screen_kv[0].offset - self.screen_prefix)
        out = ""
        for r in stream_generate(self.model, self.tok, prompt=tokens[self.screen_prefix if self.screen_kv[0].offset else 0:],
                                 max_tokens=30 * len(lines) + 20, prompt_cache=self.screen_kv):
            out += r.text
        out = clean(out)
        result = [""] * len(lines)
        for line in out.splitlines():
            m = re.match(r"\s*(\d+)[.)、:]\s*(.*)", line)
            if m and 1 <= int(m.group(1)) <= len(lines):
                result[int(m.group(1)) - 1] = m.group(2).strip()
        return result

    def reset(self):
        self.history.clear()


class ClaudeTranslator:
    """Claude via the Anthropic API. Needs ANTHROPIC_API_KEY (or an `ant auth login` profile)."""

    def __init__(self, model: str, topic: str, glossary: dict, context: int = 6):
        import anthropic

        self.anthropic = anthropic
        self.client = anthropic.Anthropic()
        self.model = model
        self.topic = topic
        self.glossary = glossary
        self.history: deque = deque(maxlen=context)
        log.info("using Claude %s for translation", model)

    def set_topic(self, topic: str):
        self.topic = topic

    def __call__(self, zh: str) -> str:
        try:
            resp = self.client.beta.messages.create(
                model=self.model,
                max_tokens=1024,
                betas=["server-side-fallback-2026-07-01"],
                fallbacks="default",
                output_config={"effort": "low"},
                system=[{"type": "text", "text": SYSTEM, "cache_control": {"type": "ephemeral"}}],
                messages=[{"role": "user", "content": build_prompt(self.topic, self.glossary, self.history, zh)}],
            )
        except self.anthropic.APIConnectionError as e:
            log.warning("Claude unreachable: %s", e)
            return ""
        except self.anthropic.APIStatusError as e:
            log.warning("Claude error %s: %s", e.status_code, e.message)
            return ""
        if resp.stop_reason == "refusal":
            log.warning("Claude declined to translate: %s", zh)
            return ""
        en = clean("".join(b.text for b in resp.content if b.type == "text"))
        self.history.append((zh, en))
        return en

    def reset(self):
        self.history.clear()


def clean(text: str) -> str:
    text = re.sub(r"<think>.*?</think>", "", text, flags=re.S)
    text = text.strip().strip('"“”').strip()
    for prefix in ("EN:", "English:"):
        if text.startswith(prefix):
            text = text[len(prefix):].strip()
    return text
