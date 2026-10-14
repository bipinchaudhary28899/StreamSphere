'use strict';

// Step 1: video file → data/<videoId>/transcript.json + meta.json
//
//   npm run transcribe -- <video file> --title "Video title" [--id my-video]
//
// transcript.json has the same shape the AI worker Lambda saves to
// rag/{uuid}/transcript.json, so whatever you build on it here works on those too.

const fs   = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { parseArgs } = require('node:util');
const ffmpegPath    = require('ffmpeg-static');
const { transcribe } = require('./lib/openai');
const { formatTime } = require('./lib/format');

const WHISPER_MAX_BYTES = 25 * 1024 * 1024;

// Whisper's own default rule for "this stretch is silence, not speech"
// (same as aiWorker.js). Drops invented filler like "Thanks for watching!".
const isLikelySilence = (seg) => seg.no_speech_prob > 0.6 && seg.avg_logprob < -1;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { title: { type: 'string' }, id: { type: 'string' } },
  });
  const videoFile = positionals[0];
  if (!videoFile || !values.title) {
    console.error('usage: npm run transcribe -- <video file> --title "Video title" [--id my-video]');
    process.exit(1);
  }
  const videoId = values.id
    ?? path.parse(videoFile).name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const dir = path.join(__dirname, 'data', videoId);
  fs.mkdirSync(dir, { recursive: true });

  // Same audio settings as the Lambda: mono, 16 kHz, 32 kbps ≈ 14 MB per hour
  const audioPath = path.join(dir, 'audio.mp3');
  console.log('Extracting audio…');
  const ff = spawnSync(ffmpegPath, [
    '-loglevel', 'error', '-y', '-i', videoFile,
    '-vn', '-ac', '1', '-ar', '16000', '-acodec', 'libmp3lame', '-b:a', '32k',
    audioPath,
  ], { encoding: 'utf8' });
  if (ff.status !== 0) throw new Error(`ffmpeg failed: ${ff.stderr.trim() || `exit ${ff.status}`}`);

  const bytes = fs.statSync(audioPath).size;
  if (bytes > WHISPER_MAX_BYTES) {
    throw new Error(`Audio is ${(bytes / 1e6).toFixed(1)} MB, over Whisper's 25 MB limit (~100 min). ` +
      'Use a shorter video for the lab; the Lambda splits long audio into parts.');
  }

  console.log(`Sending ${(bytes / 1e6).toFixed(1)} MB to Whisper…`);
  const result = await transcribe(audioPath);
  const all = result.segments ?? [];
  const segments = all
    .filter((s) => !isLikelySilence(s) && s.text.trim())
    .map((s) => ({ start: +s.start.toFixed(2), end: +s.end.toFixed(2), text: s.text.trim() }));

  const transcript = {
    version:     1,
    model:       'whisper-1',
    status:      'ok',
    language:    result.language ?? null,
    durationSec: result.duration ?? null,
    failedParts: 0,
    segments,
  };
  fs.writeFileSync(path.join(dir, 'transcript.json'), JSON.stringify(transcript, null, 2));
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(
    { videoId, title: values.title, source: path.basename(videoFile) }, null, 2));

  const minutes = (result.duration ?? 0) / 60;
  console.log(`\nVideo id: ${videoId}`);
  console.log(`${segments.length} segments over ${formatTime(result.duration ?? 0)} ` +
    `(${all.length - segments.length} dropped as silence), language: ${result.language}`);
  console.log(`Whisper cost ≈ $${(minutes * 0.006).toFixed(3)}`);
  console.log('\nFirst segments:');
  for (const s of segments.slice(0, 5)) console.log(`  ${formatTime(s.start)}  ${s.text}`);
  console.log(`\nSaved data/${videoId}/transcript.json. Next: write chunk.js, then npm run ingest -- ${videoId}`);
}

main().catch((err) => { console.error(err.message); process.exit(1); });
