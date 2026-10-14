'use strict';

// Step 2: Whisper segments → chunks. A chunk is the unit that gets embedded,
// retrieved and cited, so this file shapes retrieval quality more than any other.
//
// Each chunk is a window of about windowSec seconds that overlaps the previous
// one by up to overlapSec, with a header line so the embedding knows which
// video and moment it comes from. Boundaries prefer sentence ends: a sentence
// cut in half leaves one chunk with a fragment like "compression." that gets
// retrieved or cited without its meaning.
//
// chunk.test.js spells out the rules; run `npm test` after any change.

const { formatTime } = require('./format');

// "…efficient compression." ends a sentence; "…using presigned" doesn't
const endsSentence = (seg) => /[.!?]["')\]]?$/.test(seg.text.trim());

/**
 * @param {{ start: number, end: number, text: string }[]} segments
 *   Whisper segments on the full video's timeline (seconds), sorted by start.
 * @param {{ title: string, windowSec?: number, overlapSec?: number }} options
 * @returns {{ index: number, startSec: number, endSec: number, text: string, content: string }[]}
 *   index    — 0, 1, 2, … in time order
 *   startSec — start of the chunk's first segment
 *   endSec   — end of the chunk's last segment
 *   text     — the chunk's segment texts joined with single spaces
 *   content  — what gets embedded, and later shown to the LLM:
 *              `Video: "<title>" | <start>-<end>\nSpoken: <text>`
 *              with times from formatTime(), e.g. 'Video: "Pizza" | 00:50-01:50\nSpoken: …'
 */
function chunkTranscript(segments, { title, windowSec = 60, overlapSec = 10 }) {
  const chunks = [];
  let first    = 0;    // first segment of the chunk being built
  let prevLast = -1;   // last segment of the previous chunk

  while (first < segments.length) {
    // 1. Grow while the chunk still fits in the window. A single segment
    //    longer than the window becomes a chunk on its own.
    let last = first;
    while (last + 1 < segments.length && segments[last + 1].end - segments[first].start <= windowSec) last++;

    // 2. Unless this reaches the end of the video, step back to the latest
    //    sentence end, as long as the chunk keeps at least half a window and
    //    still adds segments the previous chunk didn't have.
    if (last < segments.length - 1) {
      for (let i = last; i > Math.max(first, prevLast); i--) {
        if (segments[i].end - segments[first].start < windowSec / 2) break;
        if (endsSentence(segments[i])) { last = i; break; }
      }
    }

    chunks.push(makeChunk(segments.slice(first, last + 1), chunks.length, title));
    if (last === segments.length - 1) break;   // no trailing chunk that only repeats the overlap

    // 3. The next chunk starts with the segments in this chunk's last
    //    overlapSec seconds, at a sentence start if one falls in that stretch.
    //    It always moves forward: i > first.
    let next = last + 1;
    for (let i = last; i > first && segments[i].start >= segments[last].end - overlapSec; i--) next = i;
    for (let i = next; i <= last; i++) {
      if (endsSentence(segments[i - 1])) { next = i; break; }
    }

    // 4. If the following segment is too long to share a window with the
    //    overlap, skip the overlap; otherwise the next chunk would add nothing new.
    if (next <= last && segments[last + 1].end - segments[next].start > windowSec) next = last + 1;

    prevLast = last;
    first    = next;
  }
  return chunks;
}

function makeChunk(group, index, title) {
  const startSec = group[0].start;
  const endSec   = group[group.length - 1].end;
  const text     = group.map((s) => s.text).join(' ');
  return {
    index,
    startSec,
    endSec,
    text,
    content: `Video: "${title}" | ${formatTime(startSec)}-${formatTime(endSec)}\nSpoken: ${text}`,
  };
}

module.exports = { chunkTranscript };
