'use strict';

// The rules chunk.js has to follow. Run with: npm test

const test   = require('node:test');
const assert = require('node:assert/strict');
const { chunkTranscript } = require('./chunk');

// 5-second segments named by position: "s0" at 0–5 s, "s1" at 5–10 s, …
const evenSegments = (count) =>
  Array.from({ length: count }, (_, i) => ({ start: i * 5, end: (i + 1) * 5, text: `s${i}` }));
const names = (chunk) => chunk.text.split(' ');

test('no segments → no chunks', () => {
  assert.deepEqual(chunkTranscript([], { title: 'T' }), []);
});

test('a short video fits in one chunk, with a header line', () => {
  const chunks = chunkTranscript(evenSegments(6), { title: 'Pizza at home' }); // 0–30 s
  assert.deepEqual(chunks, [{
    index:    0,
    startSec: 0,
    endSec:   30,
    text:     's0 s1 s2 s3 s4 s5',
    content:  'Video: "Pizza at home" | 00:00-00:30\nSpoken: s0 s1 s2 s3 s4 s5',
  }]);
});

test('times past an hour show as h:mm:ss', () => {
  const [chunk] = chunkTranscript([{ start: 3725, end: 3730, text: 'late' }], { title: 'Long talk' });
  assert.equal(chunk.content, 'Video: "Long talk" | 1:02:05-1:02:10\nSpoken: late');
});

test('chunks are numbered 0, 1, 2, … in time order', () => {
  const chunks = chunkTranscript(evenSegments(60), { title: 'T' });
  chunks.forEach((c, i) => {
    assert.equal(c.index, i);
    if (i > 0) assert.ok(c.startSec > chunks[i - 1].startSec, `chunk ${i} starts before chunk ${i - 1}`);
  });
});

test('no chunk runs longer than windowSec', () => {
  for (const c of chunkTranscript(evenSegments(60), { title: 'T', windowSec: 60 })) {
    assert.ok(c.endSec - c.startSec <= 60, `chunk ${c.index} spans ${c.startSec}–${c.endSec}`);
  }
});

test('every segment lands in at least one chunk', () => {
  const segs = evenSegments(60);
  const seen = new Set(chunkTranscript(segs, { title: 'T' }).flatMap(names));
  for (const s of segs) assert.ok(seen.has(s.text), `${s.text} is in no chunk`);
});

test('neighbouring chunks overlap, by at most overlapSec', () => {
  const chunks = chunkTranscript(evenSegments(60), { title: 'T', windowSec: 60, overlapSec: 10 });
  assert.ok(chunks.length > 1);
  for (let i = 1; i < chunks.length; i++) {
    const overlap = chunks[i - 1].endSec - chunks[i].startSec;
    assert.ok(overlap > 0, `chunks ${i - 1} and ${i} don't overlap`);
    assert.ok(overlap <= 10, `chunks ${i - 1} and ${i} overlap by ${overlap} s`);
  }
});

test('overlapSec: 0 gives back-to-back chunks', () => {
  const chunks = chunkTranscript(evenSegments(60), { title: 'T', windowSec: 60, overlapSec: 0 });
  for (let i = 1; i < chunks.length; i++) assert.equal(chunks[i].startSec, chunks[i - 1].endSec);
});

test('the last chunk adds something new, not just the overlap again', () => {
  // 0–110 s: a second chunk at 50–110 already reaches the end
  const chunks = chunkTranscript(evenSegments(22), { title: 'T', windowSec: 60, overlapSec: 10 });
  for (let i = 1; i < chunks.length; i++) {
    const before = new Set(names(chunks[i - 1]));
    assert.ok(names(chunks[i]).some((n) => !before.has(n)), `chunk ${i} only repeats chunk ${i - 1}`);
  }
});

// Same 5-second segments, with a full stop after the given ones: "s9."
const withSentenceEnds = (count, ends) =>
  evenSegments(count).map((s, i) => (ends.includes(i) ? { ...s, text: `${s.text}.` } : s));

test('a chunk ends where a sentence ends, rather than mid-sentence', () => {
  // The window allows s0–s11 (0–60 s), but the last sentence ends after s9 (50 s)
  const chunks = chunkTranscript(withSentenceEnds(20, [9]), { title: 'T', windowSec: 60, overlapSec: 10 });
  assert.equal(chunks[0].endSec, 50);
});

test('the next chunk starts where a sentence starts, inside the overlap', () => {
  // Overlap would start at s10 (50 s), but a sentence ends after s10, so s11 (55 s) starts one
  const chunks = chunkTranscript(withSentenceEnds(20, [10, 11]), { title: 'T', windowSec: 60, overlapSec: 10 });
  assert.equal(chunks[0].endSec, 60);
  assert.equal(chunks[1].startSec, 55);
});

test('a segment longer than windowSec becomes its own chunk (and nothing loops forever)', () => {
  const segs = [
    { start: 0,  end: 5,   text: 'a' },
    { start: 5,  end: 95,  text: 'long' },
    { start: 95, end: 100, text: 'b' },
  ];
  const chunks = chunkTranscript(segs, { title: 'T', windowSec: 60, overlapSec: 10 });
  assert.ok(chunks.some((c) => c.text === 'long'), 'the long segment should be a chunk by itself');
  const seen = new Set(chunks.flatMap(names));
  for (const s of segs) assert.ok(seen.has(s.text), `${s.text} is in no chunk`);
});
