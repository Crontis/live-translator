// Reading subtitle files: parsing, telling English from other languages, joining lines into
// sentences, and picking the file that belongs to the video. No browser APIs in here, so it can
// be tested with Node (tests/subtitles.test.mjs). Injected before content.js.
// The files come from web pages, so every pattern is bounded: a hostile file must not hang the page.
globalThis.LTSubs ??= (() => {
  const CJK = '\\u3000-\\u30ff\\u3400-\\u9fff\\uac00-\\ud7af\\uff00-\\uffef';
  const HAS_CJK = new RegExp(`[${CJK}]`);
  const CJK_RUN = new RegExp(`[${CJK}]+`, 'g');
  const MAX_FILE = 3e6; // characters
  const MAX_CUE = 500;
  // Frequent in English, and not words of the other languages written in Latin letters.
  const COMMON = new Set(('the and to that you this it with what they are have here there then now your my our just ' +
    'will can how be not from when which these those would should like some going want know think because but about ' +
    'if all one click drag select first next let\'s it\'s don\'t we\'re i\'m that\'s you\'re').split(' '));
  const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', lrm: '', rlm: '', '#39': "'" };

  // The words to speak: no markup or sound descriptions. Chinese stays in; english() removes it.
  function speakable(raw) {
    return raw.slice(0, MAX_CUE * 4).replace(/<[^<>\n]{0,200}>|\{\\[^{}\n]{0,200}\}/g, '')
      .replace(/&(#39|[a-z]{2,5});/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m)
      .replace(/\[[^[\]]{0,200}\]|[♪♫]/g, ' ')
      .replace(/\((?:[a-z]{1,15} ){0,2}(?:laugh(?:ter|s|ing)?|applause|cheer(?:s|ing)|music|audience|sighs?|coughs?)\)/gi, ' ').split('\n')
      .map((l) => l.replace(/^\s{0,20}(?:-|>>)/, '').replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n').slice(0, MAX_CUE);
  }

  // .srt, .vtt, or YouTube's json3 -> cues {start, end, text}, in order.
  function parse(txt) {
    if (txt.length > MAX_FILE) return [];
    const cues = [];
    const add = (start, end, raw) => {
      const text = speakable(raw);
      if (text && end > start) cues.push({ start, end, text });
    };
    if (/^\s{0,20}\{/.test(txt)) {
      let data;
      try { data = JSON.parse(txt); } catch { return []; }
      for (const e of Array.isArray(data.events) ? data.events : []) {
        if (!Array.isArray(e.segs) || e.aAppend) continue;
        add(e.tStartMs / 1000, (e.tStartMs + (e.dDurationMs || 3000)) / 1000, e.segs.map((s) => s.utf8 || '').join(''));
      }
      return tidy(cues);
    }
    const T = '(?:(\\d{1,3}):)?(\\d{1,2}):(\\d{1,2})(?:[,.](\\d{1,9}))?';
    const TIMES = new RegExp(`^\\s{0,20}${T}\\s{0,20}-->\\s{0,20}${T}(?:\\s|$)`);
    const seconds = (h, m, s, f) => Number(h || 0) * 3600 + Number(m) * 60 + Number(s) + Number(`0.${f || 0}`);
    let cue = null; // {start, end, lines}; the text ends at an empty line or the next time line
    const done = () => { if (cue) add(cue.start, cue.end, cue.lines.join('\n')); cue = null; };
    for (const line of txt.replace(/\r\n?/g, '\n').split('\n')) {
      const m = line.includes('-->') && line.length < 400 && line.match(TIMES);
      if (m) {
        // Files without empty lines: the number before the time line belongs to this cue.
        if (cue?.lines.length > 1 && /^\d{1,6}$/.test(cue.lines[cue.lines.length - 1].trim())) cue.lines.pop();
        done();
        cue = { start: seconds(m[1], m[2], m[3], m[4]), end: seconds(m[5], m[6], m[7], m[8]), lines: [] };
      } else if (!line.trim()) { if (cue?.lines.length) done(); }
      else if (cue && cue.lines.length < 20) cue.lines.push(line);
    }
    done();
    return tidy(cues);
  }

  // In order, without repeats, and no cue running into the next one.
  function tidy(cues) {
    cues.sort((a, b) => a.start - b.start);
    const out = [];
    for (const c of cues) {
      const last = out[out.length - 1];
      if (last && last.text === c.text && c.start - last.end < 0.1) { last.end = Math.max(last.end, c.end); continue; }
      // The Chinese and the English cue of a bilingual file have the same time: keep both here.
      if (last && last.end > c.start && c.start > last.start) last.end = Math.max(c.start, last.start + 0.1);
      out.push({ ...c });
    }
    return out;
  }

  // The English cues of a file, or null if it is in another language. `hint`: its address or the
  // track's language says it is English, which helps with terse or very short files.
  function english(cues, hint = false) {
    const out = [];
    for (const c of cues) {
      let lines = c.text.split('\n');
      const latin = (l) => (l.match(/[a-z]/gi) || []).length;
      // "大家好 / Hello everyone": take the second line. "Open the 图层 panel": drop the Chinese word.
      if (lines.length > 1) lines = lines.filter((l) => !HAS_CJK.test(l) || latin(l) > (l.match(CJK_RUN) || []).join('').length);
      const text = lines.join(' ').replace(CJK_RUN, ' ').replace(/\s+/g, ' ').trim();
      if (/[a-z0-9]/i.test(text)) out.push({ ...c, text });
    }
    const words = out.slice(0, 400).map((c) => c.text).join(' ').toLowerCase().replace(/’/g, "'").match(/[\p{L}']+/gu) || [];
    const share = words.filter((w) => COMMON.has(w)).length / Math.max(1, words.length);
    return words.length && share >= (hint ? 0.03 : 0.1) ? tidy(out) : null;
  }
  const saysEnglish = (url) => /(?:^|[._\-/=])(?:en|eng|english|en[-_](?:us|gb))(?:[._\-/&?#]|$)/i.test(url.slice(0, 4096));
  const notSpeech = (url) => /chapter|thumb|sprite|storyboard|metadata/i.test(url.slice(0, 4096));

  // Subtitle lines are often half sentences; join them so the voice reads whole sentences.
  function sentences(cues) {
    const out = [];
    let cur = null;
    for (const c of cues) {
      if (cur && (c.start - cur.end > 1.0 || c.end - cur.start > 8 ||
          (c.end - cur.start > 5 && /[,;:]$/.test(cur.text)) || /[.!?…]["'”’)\]]{0,4}$/.test(cur.text))) {
        out.push(cur);
        cur = null;
      }
      if (!cur) cur = { start: c.start, end: c.end, text: c.text };
      else { cur.end = Math.max(cur.end, c.end); cur.text += ' ' + c.text; }
    }
    if (cur) out.push(cur);
    for (const s of out) s.id = `${s.start.toFixed(2)}|${s.text}`;
    return out;
  }

  // Streams load their subtitles in many small files (seg-1.vtt, seg-2.vtt, ...). Files whose names
  // differ only in a number and that don't contradict each other become one. `merged` keeps the
  // result between calls, because the picker remembers which file it used.
  function joinPieces(files, merged) {
    const groups = new Map();
    for (const f of files) {
      const key = f.url.split(/[?#]/)[0].replace(/[^/]*$/, (name) => name.replace(/\d+/g, '#'));
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(f);
    }
    const out = [];
    for (const [key, group] of groups) {
      if (group.length < 2) { out.push(...group); continue; }
      const m = merged.get(key) || { url: key, usedFor: null, at: group[0].at, count: 0 };
      if (m.count !== group.length) {
        m.count = group.length;
        // Pieces may repeat a line of their neighbour. Different lines at the same time mean
        // that these are separate files after all (lesson-1.srt, lesson-2.srt).
        const cues = group.flatMap((f) => f.raw.map((c) => ({ ...c, url: f.url }))).sort((a, b) => a.start - b.start);
        m.separate = cues.some((c, i) => i && c.url !== cues[i - 1].url && c.text !== cues[i - 1].text && c.start < cues[i - 1].end - 0.1);
        m.cues = m.separate ? null : english(tidy(cues), group.some((f) => saysEnglish(f.url)));
      }
      merged.set(key, m);
      if (m.separate) out.push(...group); else out.push(m);
    }
    return out;
  }

  // Decides which file belongs to the video that is playing. A page can go to the next lesson
  // without a reload, load the next lesson's file early, or play an ad first. So once a video has a
  // file it keeps it, and a file that was used for one video is not used for another.
  // files: [{url, cues (English) or null, at}]; the picker adds usedFor and page. now and at in ms.
  function picker() {
    let cur = null; // {loads, duration, page, seen, seenAt, since, file, again}
    return (files, { loads, duration, page }, now) => {
      if (!(duration > 0)) return null; // nothing loaded yet
      const fits = (f) => f.cues?.length && !(f.cues[f.cues.length - 1].start > duration + 5);
      const fresh = (f) => f.usedFor == null && fits(f);
      const newest = (list) => list.sort((a, b) => b.at - a.at)[0] || null;
      const use = (f, again) => {
        Object.assign(cur, { file: f, again });
        if (f) Object.assign(f, { usedFor: duration, page: cur.page });
        return f;
      };
      // The same video: nothing was loaded since, or the same length again on the same page (the
      // player switched the quality) and no newer file came that could mean another lesson.
      const same = cur && (cur.loads === loads || (cur.page === page && Math.abs(cur.duration - duration) < 0.5 &&
        !files.some((f) => fresh(f) && f.at > now - 30000 && (!cur.file || f.at > cur.file.at))));
      if (same) {
        Object.assign(cur, { loads, duration });
        // A new address usually comes just before its video. If none follows, it is still this one.
        if (page !== cur.seen) Object.assign(cur, { seen: page, seenAt: now });
        else if (page !== cur.page && now - cur.seenAt > 10000) { cur.page = page; if (cur.file) cur.file.page = page; }
        const own = cur.again && newest(files.filter((f) => fresh(f) && f.at > cur.since));
        if (own) return use(own, false); // the file that was used before was only a guess
        if (cur.file && files.includes(cur.file)) return cur.file;
      }
      const before = cur;
      if (!same) cur = { loads, duration, page, seen: page, seenAt: now, since: now, file: null, again: false };

      const known = files.filter((f) => f.usedFor != null && fits(f) && f.page === page && Math.abs(f.usedFor - duration) < 0.5);
      const moved = !same && before && before.page !== page;
      if (moved && known.length) return use(newest(known), true); // back to an earlier lesson
      const next = newest(files.filter((f) => fresh(f) && !(before?.file && f.at < before.file.at)));
      if (next) return use(next, false);
      if (known.length) return use(newest(known), true);
      // Used for the previous video, but it came in the middle of it, shortly before this one.
      const early = !same && before && newest(files.filter((f) => fits(f) && f.usedFor != null &&
        f.at > before.since + 10000 && f.at > now - 30000));
      return use(early || newest(files.filter(fresh)), true);
    };
  }

  return { parse, tidy, speakable, english, saysEnglish, notSpeech, sentences, joinPieces, picker };
})();
