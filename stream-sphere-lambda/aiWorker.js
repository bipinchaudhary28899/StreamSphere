'use strict';

/**
 * aiWorker.js — AI pipeline + thumbnail + preview
 *
 * Invoked by the orchestrator in parallel with the rendition workers.
 * Owns everything that touches OpenAI/HuggingFace AND the two visual
 * assets (thumbnail.jpg, preview.mp4) that don't belong to any rendition.
 *
 * Lambda settings (configure in AWS console):
 *   Handler  : aiWorker.handler
 *   Memory   : 1024 MB   (ffmpeg for frames/audio + network-heavy AI calls)
 *   Timeout  : 10 min
 *   Layers   : ffmpeg binary layer (same as before)
 *
 * Event payload (sent by orchestrator):
 *   { bucket: string, rawKey: string, uuid: string }
 *
 * Return value (received by orchestrator via Payload):
 *   { aiSummary: string, category: string, title: string }   (title goes on to the RAG indexer)
 *
 * Side-effects on S3 (before returning):
 *   Videos/hls/{uuid}/thumbnail.jpg
 *   Videos/hls/{uuid}/preview.mp4
 *   rag/{uuid}/transcript.json   — full-length transcript, timestamped segments
 *   rag/{uuid}/frames.json       — snapshot manifest: [{ t, key }]
 *   rag/{uuid}/frames/*.jpg      — evenly spaced snapshots
 *
 * The rag/ files are source material for the RAG indexer. The execution role
 * needs s3:PutObject on rag/* as well; those uploads are non-fatal.
 */

const { downloadFromS3, uploadToS3, ffmpeg, tmpFfmpeg } = require('./shared');
const fs           = require('fs');
const path         = require('path');
const os           = require('os');
const { spawn, spawnSync } = require('child_process');

// ── Config ────────────────────────────────────────────────────────────────────
const CLOUDFRONT_URL     = (process.env.CLOUDFRONT_URL    || '').replace(/\/$/, '');
const BACKEND_URL        = (process.env.BACKEND_URL       || '').replace(/\/$/, '');
const HLS_WEBHOOK_SECRET = process.env.HLS_WEBHOOK_SECRET;
const OPENAI_API_KEY     = process.env.OPENAI_API_KEY;
const HF_API_KEY         = process.env.HUGGING_FACE_API_KEY;

// ── RAG capture ───────────────────────────────────────────────────────────────
// The whole video is transcribed once. RAG gets every timestamped segment; the
// summary only reads a bounded excerpt of it.
const RAG_PREFIX               = 'rag';
const AUDIO_PART_SEC           = 600;   // one Whisper call per 10 min of audio
const WHISPER_CONCURRENCY      = 4;
const SNAPSHOT_MIN_GAP_SEC     = 30;
const SNAPSHOT_MAX             = 40;    // long videos get wider gaps, not more frames
const SUMMARY_TRANSCRIPT_CHARS = 4000;

// Identical category list to handler.js — anchoring order preserved
const CATEGORIES = [
  'Music', 'Gaming', 'Sports', 'Movies', 'Comedy', 'Web Series', 'Learning',
  'Podcasts', 'News', 'Fitness', 'Vlogs', 'Travel', 'Tech', 'Food & Recipes',
  'Motivation', 'Short Films', 'Art & Design', 'Fashion', 'Kids', 'History',
  'DIY', 'Documentaries', 'Spirituality', 'Real Estate', 'Automotive', 'Science',
  'Nature', 'Animals', 'Health & Wellness', 'Business & Finance',
  'Personal Development', 'Unboxing & Reviews', 'Live Streams',
  'Events & Conferences', 'Memes & Challenges', 'festivals', 'Interviews',
  'Trailers & Teasers', 'Animation', 'Magic & Illusions', 'Comedy Skits',
  'Parodies', 'Reaction Videos', 'ASMR',
];

// ════════════════════════════════════════════════════════════════════════════════
// FFmpeg helpers
// ════════════════════════════════════════════════════════════════════════════════

function generateThumbnail(inputPath, outputPath) {
  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .seekInput(1)
      .videoFilter('scale=854:480:force_original_aspect_ratio=decrease,pad=854:480:(ow-iw)/2:(oh-ih)/2')
      .outputOptions(['-vframes 1', '-q:v 2'])
      .output(outputPath)
      .on('end',   resolve)
      .on('error', (err) => reject(new Error(`Thumbnail failed: ${err.message}`)))
      .run();
  });
}

function generatePreview(inputPath, outputPath) {
  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .setStartTime(0).setDuration(8)
      .videoCodec('libx264').audioCodec('aac')
      .videoFilter('scale=854:480:force_original_aspect_ratio=decrease,pad=854:480:(ow-iw)/2:(oh-ih)/2')
      .videoBitrate('600k').audioBitrate('64k')
      .outputOptions(['-profile:v baseline', '-level 3.0', '-movflags +faststart', '-pix_fmt yuv420p'])
      .output(outputPath)
      .on('end',   resolve)
      .on('error', (err) => reject(new Error(`Preview failed: ${err.message}`)))
      .run();
  });
}

// Full-length audio, written straight into AUDIO_PART_SEC parts so the Whisper
// calls can run in parallel, each far below Whisper's 25 MB upload limit.
// 16 kHz mono at 32 kbps is ~14 MB/hour; Whisper resamples to 16 kHz anyway.
// Resolves to [{ path, start }]; start comes from ffmpeg's segment list, so
// segment timestamps can be shifted back onto the full video's timeline.
function extractAudioParts(inputPath, partsDir) {
  fs.mkdirSync(partsDir, { recursive: true });
  const listPath = path.join(partsDir, 'parts.csv');
  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .outputOptions([
        '-vn',                  // drop video stream
        '-ac', '1',             // mono
        '-ar', '16000',
        '-acodec', 'libmp3lame',
        '-b:a', '32k',
        '-f', 'segment',
        '-segment_time', String(AUDIO_PART_SEC),
        '-segment_list', listPath,
        '-segment_list_type', 'csv',
        '-reset_timestamps', '1',
      ])
      .output(path.join(partsDir, 'part_%03d.mp3'))
      .on('end', () => {
        const parts = fs.readFileSync(listPath, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => {
            const [file, start] = line.split(',');
            return { path: path.join(partsDir, file), start: Number(start) };
          });
        resolve(parts);
      })
      .on('error', (err) => reject(new Error(`Audio extraction failed: ${err.message}`)))
      .run();
  });
}

// Audio stream presence and duration, parsed from ffmpeg -i stderr (no ffprobe needed).
function probeSource(inputPath) {
  const result = spawnSync(tmpFfmpeg, ['-i', inputPath], { timeout: 10000 });
  const stderr   = result.stderr?.toString() ?? '';
  const hasAudio = stderr.includes('Audio:');
  const m        = stderr.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/);
  const durationSec = m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
  console.log(`[AI] Audio stream detected: ${hasAudio}, duration: ${durationSec ?? 'unknown'}s`);
  return { hasAudio, durationSec };
}

// Run ffmpeg without blocking the event loop: spawnSync here would stall the
// Whisper uploads running alongside. Only the stderr tail is kept, for logs;
// stdout is ignored, because an unread pipe fills up and hangs ffmpeg.
function runFfmpeg(args, timeoutMs) {
  return new Promise((resolve) => {
    const proc = spawn(tmpFfmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderrTail = '';
    proc.stderr.on('data', (d) => { stderrTail = (stderrTail + d).slice(-500); });
    const timer = setTimeout(() => proc.kill('SIGKILL'), timeoutMs);
    proc.on('error', (err) => { clearTimeout(timer); resolve({ ok: false, stderrTail: err.message }); });
    proc.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, stderrTail }); });
  });
}

// Run fn over items with at most `limit` in flight; results keep input order.
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(lanes);
  return results;
}

// Scene-change keyframe extraction — threshold 0.3 catches genuine cuts without
// firing on camera shakes. Capped at 5 frames to control cost.
async function extractSceneFrames(inputPath, framesDir) {
  fs.mkdirSync(framesDir, { recursive: true });
  const { ok, stderrTail } = await runFfmpeg([
    '-i', inputPath,
    '-vf', 'select=gt(scene\\,0.3),scale=512:288',
    '-vsync', 'vfr',
    '-q:v', '3',
    '-frames:v', '5',
    path.join(framesDir, 'scene_%03d.jpg'),
  ], 30000);

  if (!ok && stderrTail) {
    console.warn('[AI] Scene detection stderr:', stderrTail.slice(-300));
  }
  return fs.readdirSync(framesDir)
    .filter(f => f.startsWith('scene_'))
    .map(f => path.join(framesDir, f));
}

// Fallback: fixed timestamps (1s, 10s, 30s) — works for any video length.
async function extractFallbackFrames(inputPath, framesDir) {
  const timestamps = [1, 10, 30];
  const frames = [];
  for (let i = 0; i < timestamps.length; i++) {
    const outputPath = path.join(framesDir, `fallback_${i}.jpg`);
    await runFfmpeg([
      '-ss', String(timestamps[i]),
      '-i', inputPath,
      '-vframes', '1',
      '-q:v', '3',
      '-vf', 'scale=512:288:force_original_aspect_ratio=decrease',
      outputPath,
    ], 15000);
    if (fs.existsSync(outputPath)) frames.push(outputPath);
  }
  return frames;
}

async function extractKeyframes(inputPath, framesDir) {
  const sceneFrames = await extractSceneFrames(inputPath, framesDir);
  if (sceneFrames.length > 0) {
    console.log(`[AI] Scene detection: ${sceneFrames.length} keyframes`);
    return sceneFrames;
  }
  console.log('[AI] Scene detection yielded 0 frames — using timestamp fallback');
  const fallbackFrames = await extractFallbackFrames(inputPath, framesDir);
  console.log(`[AI] Fallback frames: ${fallbackFrames.length}`);
  return fallbackFrames;
}

// Evenly spaced snapshots for RAG, each tagged with its time in the video: one
// every SNAPSHOT_MIN_GAP_SEC, spread wider on long videos so there are never
// more than SNAPSHOT_MAX. Seeking before -i jumps to the nearest keyframe
// instead of decoding everything up to it, so long videos cost the same.
async function extractSnapshots(inputPath, durationSec, dir) {
  if (!durationSec) {
    console.warn('[AI] Unknown duration — skipping RAG snapshots');
    return [];
  }
  fs.mkdirSync(dir, { recursive: true });
  const gap   = Math.max(SNAPSHOT_MIN_GAP_SEC, durationSec / SNAPSHOT_MAX);
  const times = [];
  for (let t = gap / 2; t < durationSec; t += gap) times.push(+t.toFixed(1));
  if (!times.length) times.push(+(durationSec / 2).toFixed(1));

  const results = await mapLimit(times, 4, async (t, i) => {
    const file = path.join(dir, `snap_${String(i).padStart(3, '0')}.jpg`);
    const { ok } = await runFfmpeg([
      '-loglevel', 'error',
      '-ss', String(t),
      '-i', inputPath,
      '-frames:v', '1',
      '-q:v', '3',
      '-vf', 'scale=512:288:force_original_aspect_ratio=decrease',
      '-y', file,
    ], 20000);
    return ok && fs.existsSync(file) ? { t, file } : null;
  });
  const snapshots = results.filter(Boolean);
  console.log(`[AI] RAG snapshots: ${snapshots.length}/${times.length}`);
  return snapshots;
}

// ════════════════════════════════════════════════════════════════════════════════
// AI helpers (Phase 2–6 from original handler.js)
// ════════════════════════════════════════════════════════════════════════════════

async function fetchVideoMeta(rawS3Key) {
  try {
    const s3url = `${CLOUDFRONT_URL}/${rawS3Key}`;
    const res = await fetch(
      `${BACKEND_URL}/api/internal/video-meta?s3url=${encodeURIComponent(s3url)}`,
      { headers: { 'x-hls-secret': HLS_WEBHOOK_SECRET }, signal: AbortSignal.timeout(8000) },
    );
    if (!res.ok) { console.warn(`[AI] video-meta ${res.status}`); return { title: '', description: '' }; }
    return await res.json();
  } catch (err) {
    console.warn('[AI] fetchVideoMeta error:', err.message);
    return { title: '', description: '' };
  }
}

// Whisper's own default rule for "this stretch is silence, not speech". Without
// it, music and quiet stretches come back as invented filler ("Thanks for
// watching!") that RAG would later retrieve as if someone had said it.
function isLikelySilence(seg) {
  return seg.no_speech_prob > 0.6 && seg.avg_logprob < -1;
}

// One Whisper call. verbose_json returns segments with start/end times (relative
// to this part). Retries rate limits, server errors and timeouts, but never
// starts an attempt past the deadline.
async function transcribePart(part, deadline) {
  const form = new FormData();
  form.append('file', new Blob([fs.readFileSync(part.path)], { type: 'audio/mpeg' }), path.basename(part.path));
  form.append('model', 'whisper-1');
  form.append('response_format', 'verbose_json');
  form.append('timestamp_granularities[]', 'segment');

  let lastError = 'out of time';
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) await new Promise(r => setTimeout(r, attempt * 2000));
    const budgetMs = Math.min(120000, deadline - Date.now());
    if (budgetMs < 5000) { lastError = 'out of time'; break; }

    let res;
    try {
      res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${OPENAI_API_KEY}` },
        body: form,
        signal: AbortSignal.timeout(budgetMs),
      });
    } catch (err) {
      lastError = err.message;
      continue;
    }
    if (res.ok) return res.json();
    lastError = `HTTP ${res.status}`;
    if (![429, 500, 502, 503, 504].includes(res.status)) break;
  }
  throw new Error(lastError);
}

// Transcribe every part and stitch the segments back onto the full video's
// timeline. A failed part leaves a gap instead of failing the whole video.
async function transcribeFull(parts, deadline) {
  if (!OPENAI_API_KEY) { console.warn('[AI] OPENAI_API_KEY not set — skipping Whisper'); return null; }

  const results = await mapLimit(parts, WHISPER_CONCURRENCY, (part) =>
    transcribePart(part, deadline).catch((err) => {
      console.warn(`[AI] Whisper failed for part at ${part.start}s: ${err.message}`);
      return null;
    }));

  const segments = [];
  let language = null;
  results.forEach((r, i) => {
    if (!r) return;
    language = language ?? r.language ?? null;
    for (const s of r.segments ?? []) {
      const text = s.text?.trim();
      if (!text || isLikelySilence(s)) continue;
      segments.push({
        start: +(parts[i].start + s.start).toFixed(2),
        end:   +(parts[i].start + s.end).toFixed(2),
        text,
      });
    }
  });
  const failedParts = results.filter(r => !r).length;
  console.log(`[AI] Whisper: ${segments.length} segments from ${parts.length - failedParts}/${parts.length} parts`);
  return { language, segments, failedParts };
}

function transcriptStatus(hasAudio, transcription, partCount) {
  if (!hasAudio) return 'no_audio';
  if (!transcription || transcription.failedParts === partCount) return 'failed';
  return transcription.failedParts ? 'partial' : 'ok';
}

// The summary needs the gist, not every word: a bounded sample of the full
// transcript, taken from evenly spaced points so a long video isn't summarised
// from its intro alone.
function transcriptExcerpt(text, maxChars) {
  if (text.length <= maxChars) return text;
  const pieces = 4;
  const size   = Math.floor(maxChars / pieces);
  const stride = (text.length - size) / (pieces - 1);
  return Array.from({ length: pieces }, (_, i) => {
    const from = Math.round(i * stride);
    return text.slice(from, from + size);
  }).join(' … ');
}

// Upload the RAG source material. Non-fatal: failing here must never stop the
// video from publishing.
async function saveRagMaterial({ bucket, uuid, tmpDir, transcriptDoc, snapshots, durationSec }) {
  try {
    const prefix = `${RAG_PREFIX}/${uuid}/`;
    const frames = snapshots.map(s => ({ t: s.t, key: `${prefix}frames/${path.basename(s.file)}` }));
    const transcriptPath = path.join(tmpDir, 'transcript.json');
    const framesPath     = path.join(tmpDir, 'frames.json');
    fs.writeFileSync(transcriptPath, JSON.stringify(transcriptDoc));
    fs.writeFileSync(framesPath, JSON.stringify({ version: 1, durationSec, frames }));

    const results = await Promise.allSettled([
      uploadToS3(transcriptPath, bucket, `${prefix}transcript.json`, 'application/json'),
      uploadToS3(framesPath,     bucket, `${prefix}frames.json`,     'application/json'),
      ...snapshots.map((s, i) => uploadToS3(s.file, bucket, frames[i].key, 'image/jpeg')),
    ]);
    const failed = results.filter(r => r.status === 'rejected');
    if (failed.length) {
      console.warn(`[AI] RAG upload: ${failed.length}/${results.length} failed — ${failed[0].reason?.message}`);
    } else {
      console.log(`[AI] Saved RAG material under ${prefix} (${transcriptDoc.segments.length} segments, ${frames.length} snapshots)`);
    }
  } catch (err) {
    console.warn('[AI] RAG material not saved:', err.message);
  }
}

async function describeFrames(framePaths) {
  if (!framePaths.length) { console.log('[AI] No frames — skipping vision'); return null; }
  if (!OPENAI_API_KEY)    { console.warn('[AI] OPENAI_API_KEY not set — skipping vision'); return null; }
  try {
    const imageContent = framePaths.slice(0, 5).map(fp => ({
      type: 'image_url',
      image_url: {
        url: `data:image/jpeg;base64,${fs.readFileSync(fp).toString('base64')}`,
        detail: 'low',  // 85 tokens/image — 5 frames ≈ $0.00006
      },
    }));
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        max_tokens: 200,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'These are keyframes from a video. Describe: the type of content (tutorial, music video, gaming, vlog, etc.), the setting or environment, people or activity visible, and any text or branding on screen. 2–3 sentences, factual and specific.' },
            ...imageContent,
          ],
        }],
      }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) { console.warn(`[AI] GPT-4o-mini vision HTTP ${res.status}`); return null; }
    const data = await res.json();
    const result = data.choices?.[0]?.message?.content?.trim() ?? null;
    if (result) console.log(`[AI] Visual summary: ${result.slice(0, 100)}…`);
    return result;
  } catch (err) {
    console.warn('[AI] Vision error:', err.message);
    return null;
  }
}

async function synthesizeSummary({ title, description, transcript, visualSummary }) {
  const signals = [
    title         ? `Video title: ${title}`                                              : null,
    description   ? `Uploader description: ${description}`                               : null,
    transcript    ? `Spoken content (transcript): ${transcriptExcerpt(transcript, SUMMARY_TRANSCRIPT_CHARS)}` : null,
    visualSummary ? `Visual content (from keyframes): ${visualSummary}`                  : null,
  ].filter(Boolean).join('\n\n');

  if (!OPENAI_API_KEY || !signals) {
    return [title, description, visualSummary].filter(Boolean).join('. ') || title || 'Video';
  }
  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        max_tokens: 250,
        messages: [
          {
            role: 'system',
            content:
              'You write concise video summaries for content classification. ' +
              'Output a single paragraph (3–4 sentences) covering: what the video is about, ' +
              'its genre or format, key topics or themes, and intended audience. ' +
              'Be specific and factual. Do not speculate beyond what the signals tell you.',
          },
          { role: 'user', content: signals },
        ],
      }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const summary = data.choices?.[0]?.message?.content?.trim();
    if (summary) { console.log(`[AI] aiSummary: ${summary.slice(0, 120)}…`); return summary; }
    return signals;
  } catch (err) {
    console.warn('[AI] Synthesis error:', err.message);
    return [title, description, visualSummary].filter(Boolean).join('. ') || title || 'Video';
  }
}

async function categorize(aiSummary) {
  if (!HF_API_KEY) { console.warn('[AI] HUGGING_FACE_API_KEY not set — defaulting to General'); return 'General'; }

  const MAX_RETRIES = 3;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await fetch(
        'https://router.huggingface.co/hf-inference/models/facebook/bart-large-mnli',
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${HF_API_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            inputs: aiSummary,
            parameters: {
              candidate_labels: CATEGORIES,
              hypothesis_template: 'This video belongs to the {} genre or category.',
            },
          }),
          signal: AbortSignal.timeout(25000),
        },
      );

      if (res.ok) {
        const raw = await res.json();
        console.log('[AI] HuggingFace raw:', JSON.stringify(raw).slice(0, 300));
        const result = Array.isArray(raw) ? raw[0] : raw;
        let category = 'General';
        let score;
        if (result?.labels?.length) {
          category = result.labels[0];
          score    = result.scores?.[0];
        } else if (result?.label) {
          category = result.label;
          score    = result.score;
        }
        console.log(`[AI] HuggingFace category: ${category} (score: ${score?.toFixed?.(3) ?? score})`);
        return category;
      }

      if ([429, 503].includes(res.status) && attempt < MAX_RETRIES) {
        const delay = attempt * 1000;
        console.warn(`[AI] HuggingFace attempt ${attempt} failed (${res.status}) — retrying in ${delay}ms`);
        await new Promise(r => setTimeout(r, delay));
      } else {
        console.warn(`[AI] HuggingFace non-retryable HTTP ${res.status}`);
        return 'General';
      }
    } catch (err) {
      if (attempt < MAX_RETRIES) {
        await new Promise(r => setTimeout(r, attempt * 1000));
      } else {
        console.warn('[AI] HuggingFace error:', err.message);
        return 'General';
      }
    }
  }
  return 'General';
}

// ════════════════════════════════════════════════════════════════════════════════
// MAIN HANDLER
// ════════════════════════════════════════════════════════════════════════════════

exports.handler = async (event, context) => {
  const { bucket, rawKey, uuid } = event;
  const BUCKET = bucket || process.env.AWS_S3_BUCKET_NAME;

  // Stop starting Whisper calls 90 s before the Lambda timeout, so a very long
  // video still gets its summary and category (with a partial transcript)
  // instead of the whole worker timing out.
  const deadline = Date.now() + (context?.getRemainingTimeInMillis?.() ?? 600000) - 90000;

  console.log(`[AI] Starting — source: ${rawKey}`);

  const tmpDir        = fs.mkdtempSync(path.join(os.tmpdir(), `ai-${uuid}-`));
  const rawLocalPath  = path.join(tmpDir, 'source' + path.extname(rawKey));
  const audioDir      = path.join(tmpDir, 'audio');
  const framesDir     = path.join(tmpDir, 'frames');
  const snapshotsDir  = path.join(tmpDir, 'snapshots');
  const thumbnailPath = path.join(tmpDir, 'thumbnail.jpg');
  const previewPath   = path.join(tmpDir, 'preview.mp4');
  const hlsPrefix     = `Videos/hls/${uuid}/`;

  try {
    // ── Download source ────────────────────────────────────────────────────────
    console.log('[AI] Downloading source from S3…');
    await downloadFromS3(BUCKET, rawKey, rawLocalPath);
    console.log('[AI] Download complete.');

    const { hasAudio, durationSec } = probeSource(rawLocalPath);

    // ── Thumbnail, preview, audio extraction — all in parallel ────────────────
    // These are independent: no output of one is the input of another.
    const [, , audioParts] = await Promise.all([
      generateThumbnail(rawLocalPath, thumbnailPath)
        .then(() => console.log('[AI] thumbnail.jpg done.')),
      generatePreview(rawLocalPath, previewPath)
        .then(() => console.log('[AI] preview.mp4 done.')),
      hasAudio
        ? extractAudioParts(rawLocalPath, audioDir)
            .then((parts) => { console.log(`[AI] audio done — ${parts.length} part(s).`); return parts; })
            .catch((err) => { console.warn('[AI] Audio extraction failed:', err.message); return null; })
        : Promise.resolve(null),
    ]);

    // ── Upload thumbnail + preview immediately (don't wait for AI to finish) ──
    // Fire-and-forget upload promise; we await it before returning.
    const mediaUploadPromise = Promise.all([
      uploadToS3(thumbnailPath, BUCKET, `${hlsPrefix}thumbnail.jpg`, 'image/jpeg')
        .then(() => console.log('[AI] Uploaded thumbnail.jpg')),
      uploadToS3(previewPath, BUCKET, `${hlsPrefix}preview.mp4`, 'video/mp4')
        .then(() => console.log('[AI] Uploaded preview.mp4')),
    ]);

    // ── Metadata ──────────────────────────────────────────────────────────────
    console.log('[AI] Fetching video metadata…');
    const { title, description } = await fetchVideoMeta(rawKey);
    console.log(`[AI] title="${title}" hasAudio=${hasAudio} audioParts=${audioParts?.length ?? 0}`);

    // ── Phase 4: Whisper + vision + RAG snapshots in parallel ──────────────────
    console.log('[AI] Running Whisper + vision + snapshots in parallel…');
    const [transcriptResult, visualResult, snapshotResult] = await Promise.allSettled([
      audioParts?.length
        ? transcribeFull(audioParts, deadline)
        : Promise.resolve(null),
      extractKeyframes(rawLocalPath, framesDir)
        .then(frames => describeFrames(frames)),
      extractSnapshots(rawLocalPath, durationSec, snapshotsDir),
    ]);

    const transcription = transcriptResult.status === 'fulfilled' ? transcriptResult.value : null;
    const visualSummary = visualResult.status     === 'fulfilled' ? visualResult.value     : null;
    const snapshots     = snapshotResult.status   === 'fulfilled' ? snapshotResult.value   : [];

    if (transcriptResult.status === 'rejected') console.warn('[AI] Transcript step rejected:', transcriptResult.reason);
    if (visualResult.status     === 'rejected') console.warn('[AI] Visual step rejected:',    visualResult.reason);
    if (snapshotResult.status   === 'rejected') console.warn('[AI] Snapshot step rejected:',  snapshotResult.reason);

    // ── RAG material: the full transcript + snapshots ─────────────────────────
    const status = transcriptStatus(hasAudio, transcription, audioParts?.length ?? 0);
    const ragUploadPromise = saveRagMaterial({
      bucket: BUCKET,
      uuid,
      tmpDir,
      snapshots,
      durationSec,
      transcriptDoc: {
        version:     1,
        model:       'whisper-1',
        status,
        language:    transcription?.language ?? null,
        durationSec,
        failedParts: transcription?.failedParts ?? 0,
        segments:    transcription?.segments ?? [],
      },
    });

    // The summary treats very little speech as non-speech audio (music, ambience)
    const fullText  = (transcription?.segments ?? []).map(s => s.text).join(' ');
    const wordCount = fullText.split(/\s+/).filter(Boolean).length;
    if ((status === 'ok' || status === 'partial') && wordCount < 20) {
      console.log(`[AI] Whisper returned only ${wordCount} words — treated as non-speech audio`);
    }
    const transcript = wordCount >= 20 ? fullText : null;

    // ── Phase 5 + 6: Synthesis → Categorization (sequential — cat needs summary)
    console.log('[AI] Synthesizing aiSummary…');
    const aiSummary = await synthesizeSummary({ title, description, transcript, visualSummary });

    console.log('[AI] Categorizing…');
    const category = await categorize(aiSummary);

    // ── Ensure media + RAG uploads are done before returning ──────────────────
    await Promise.all([mediaUploadPromise, ragUploadPromise]);

    console.log(`[AI] Done ✅  category="${category}"`);
    return { aiSummary, category, title };

  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
};
