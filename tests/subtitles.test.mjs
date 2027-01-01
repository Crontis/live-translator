// node --test tests/*.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import '../extension/subtitles.js';

const { parse, english, saysEnglish, sentences, picker, joinPieces } = globalThis.LTSubs;
const cue = (text) => [{ start: 0, end: 1, text }];
const srt = (...texts) => texts.map((t, i) => `${i + 1}\n00:00:0${i},000 --> 00:00:0${i},900\n${t}`).join('\n\n');

test('srt and vtt, with and without hours', () => {
  const s = '1\r\n00:00:01,500 --> 00:00:03,000\r\nHello <i>there</i>\r\nfriend\r\n\r\n2\r\n01:00:00,000 --> 01:00:02,000\r\nBye';
  assert.deepEqual(parse(s), [{ start: 1.5, end: 3, text: 'Hello there\nfriend' }, { start: 3600, end: 3602, text: 'Bye' }]);
  const vtt = 'WEBVTT\n\nNOTE x\n\nid\n00:01.000 --> 00:02.000 align:start\nTom &amp; Ann';
  assert.deepEqual(parse(vtt), [{ start: 1, end: 2, text: 'Tom & Ann' }]);
});

test('loosely written files', () => {
  const s = '1\n00:00:01 --> 00:00:02\nHello\n2\n00:00:03.500000 --> 00:00:04,5\nthere';
  assert.deepEqual(parse(s), [{ start: 1, end: 2, text: 'Hello' }, { start: 3.5, end: 4.5, text: 'there' }]);
});

test('hostile files are read quickly', () => {
  const t = Date.now();
  for (const c of ['1', '<', '[', ' ', '{\\', '-->', '&', '00:']) {
    const long = c.repeat(Math.ceil(300000 / c.length));
    english(parse(`1\n00:00:01,000 --> 00:00:02,000\n${long}\n\n${long} --> ${long}`));
  }
  assert.ok(Date.now() - t < 1500, `${Date.now() - t} ms`);
});

test('youtube json3', () => {
  const j = JSON.stringify({ events: [{ tStartMs: 0, dDurationMs: 5000, segs: [{ utf8: 'so ' }, { utf8: 'today' }] },
    { tStartMs: 2000, aAppend: 1, segs: [{ utf8: '\n' }] }, { tStartMs: 3000, dDurationMs: 1000, segs: [{ utf8: 'we draw' }] }] });
  assert.deepEqual(parse(j), [{ start: 0, end: 3, text: 'so today' }, { start: 3, end: 4, text: 'we draw' }]);
});

test('bilingual files: only the English is spoken', () => {
  const texts = (s) => english(parse(s))?.map((c) => c.text);
  assert.deepEqual(texts(srt('♪', '[Music]', '(Laughter)', '大家好\nHello to all of you')), ['Hello to all of you']);
  assert.deepEqual(texts(srt('大家好 Hello to all of you', 'Open the 图层 panel\nand click add')), ['Hello to all of you', 'Open the panel and click add']);
  const same = '1\n00:00:01,000 --> 00:00:03,000\n大家好，欢迎\n\n2\n00:00:01,000 --> 00:00:03,000\nHello and welcome to you';
  assert.deepEqual(english(parse(same)), [{ start: 1, end: 3, text: 'Hello and welcome to you' }]);
});

test('language', () => {
  for (const s of ['Today we are going to draw the head of a figure', 'Click Edit, then Transform, then Warp. Drag corner handles inward.']) assert.ok(english(cue(s)), s);
  for (const s of ['Hoy vamos a dibujar la cabeza de una figura y a ver los detalles', '今天我们要学习', '打开 Photoshop 软件',
    'Hoje vamos desenhar a cabeça de uma figura e a luz', 'Ma megrajzoljuk a fejet, és ez is egy jó példa a formára',
    'Heute zeichnen wir den Kopf in der Gruppe', 'Vandaag gaan we het hoofd tekenen, dat is de basis van de les',
    'I dag skal vi tegne et hoved for at se hvad der er i det']) assert.equal(english(cue(s)), null, s);
  assert.ok(english(cue('Hello everyone. Nice to see you'), true));
  for (const u of ['https://x/lesson.en.vtt', 'https://x/en/1.srt', 'https://x/t?lang=en&a=1']) assert.ok(saysEnglish(u), u);
  for (const u of ['https://x/lesson.zh.vtt', 'https://x/open/1.srt']) assert.ok(!saysEnglish(u), u);
});

test('lines are joined into sentences', () => {
  const cues = [{ start: 0, end: 2, text: 'Today we draw' }, { start: 2, end: 4, text: 'a head.' }, { start: 4, end: 5, text: 'Ready?' }];
  assert.deepEqual(sentences(cues).map((x) => x.text), ['Today we draw a head.', 'Ready?']);
});

const file = (end, at, cues = [{ start: end - 1, end, text: 'x' }]) => ({ cues, at: at * 1000 });
const at = (pick) => (files, loads, duration, sec, page = '/') => pick(files, { loads, duration, page }, sec * 1000);

test('picker: the newest English file that fits', () => {
  const a = file(90, 1), b = file(90, 2), zh = file(90, 3, null), long = file(500, 4);
  assert.equal(at(picker())([a, b, zh, long], 1, 100, 5), b);
  assert.equal(at(picker())([a], 1, NaN, 5), null);
});

test('picker: next lessons in the same player', () => {
  const pick = at(picker()), one = file(590, 0), two = file(500, 300);
  assert.equal(pick([one], 1, 600, 1), one);
  assert.equal(pick([one, two], 1, 600, 301), one); // the next file is loaded early
  assert.equal(pick([one, two], 1, 602, 302), one); // the player corrects the length
  assert.equal(pick([one, two], 2, 510, 600), two);
  assert.equal(pick([one, two], 3, 700, 1200), null); // a lesson without subtitles
  assert.equal(pick([one, two], 4, 600, 1300), one); // back to the first
});

test('picker: lessons skipped quickly, or of the same length', () => {
  const pick = at(picker()), one = file(90, 0);
  assert.equal(pick([one], 1, 100, 1), one);
  assert.equal(pick([one], 2, 200, 15), null);
  const again = at(picker()), a = file(90, 0), b = file(90, 60);
  assert.equal(again([a], 1, 100, 1), a);
  assert.equal(again([a, b], 2, 100, 61), b);
});

test('picker: a file that arrives before its video, after a lesson without subtitles', () => {
  const pick = at(picker()), two = file(90, 50);
  assert.equal(pick([], 1, 100, 1), null);
  pick([two], 1, 100, 50);
  assert.equal(pick([two], 2, 150, 52), two);
});

test('subtitles in pieces become one file, lessons stay apart', () => {
  const piece = (url, start, text, at = 0) => ({ url, raw: [{ start, end: start + 2, text }], cues: null, at });
  const merged = new Map();
  const a = piece('https://x/en/seg-1.vtt?k=1', 0, 'Hello and welcome'), b = piece('https://x/en/seg-2.vtt?k=2', 6, 'to this lesson');
  const [m, ...rest] = joinPieces([b, a], merged);
  assert.equal(rest.length, 0);
  assert.deepEqual(m.cues.map((c) => c.start), [0, 6]);
  assert.equal(joinPieces([b, a, piece('https://x/en/seg-3.vtt', 12, 'about the head')], merged)[0], m);
  assert.equal(m.cues.length, 3);
  assert.equal(joinPieces([piece('https://x/lesson-1.vtt', 0, 'Hello'), piece('https://x/lesson-2.vtt', 0, 'Hi')], new Map()).length, 2);
});

test('picker: lessons of the same or nearly the same length', () => {
  const one = file(39, 0), two = file(39, 23);
  let pick = at(picker());
  assert.equal(pick([one], 1, 40, 1, '/1'), one);
  assert.equal(pick([one], 1, 40, 19, '/2'), one); // the address changes first
  assert.equal(pick([one], 2, 40, 20, '/2'), null);
  assert.equal(pick([one, two], 2, 40, 23, '/2'), two); // its file comes 3 s later
  assert.equal(pick([one, two], 3, 40, 60, '/1'), one);
  pick = at(picker());
  const a = file(39, 0), b = file(39, 4);
  assert.equal(pick([a], 1, 40, 1), a);
  assert.equal(pick([a, b], 1, 40, 4), a);
  assert.equal(pick([a, b], 2, 41.5, 5), b);
});

test('picker: the same video stays the same', () => {
  const pick = at(picker()), one = file(39, 0);
  assert.equal(pick([one], 1, 40, 1, '/1'), one);
  for (const sec of [20, 25, 31, 32]) assert.equal(pick([one], 1, 40, sec, '/1/notes'), one);
  assert.equal(pick([one], 2, 40.1, 40, '/1/notes'), one); // another quality
});
