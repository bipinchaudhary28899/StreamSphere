'use strict';

/**
 * ragIndexer.js — makes a published video searchable by "Ask"
 *
 * Invoked asynchronously (InvocationType: Event) by the orchestrator once the
 * backend webhook has published the video and returned its id. It runs off the
 * publish path: a failure here never delays or blocks a video.
 *
 *   rag/{uuid}/transcript.json (written by the AI worker)
 *     → chunks (rag/chunk.js) → embeddings (OpenAI) → Postgres video_chunks
 *
 * Lambda settings (configure in AWS console):
 *   Handler : ragIndexer.handler
 *   Memory  : 256 MB   (JSON + HTTP only, no FFmpeg)
 *   Timeout : 2 min
 *   Layers  : none — this file doesn't load shared.js, which needs the FFmpeg layer
 *   Retries : Lambda retries a failed async invoke twice. Re-runs are safe: a
 *             video's rows are replaced in a single transaction.
 *
 * Environment variables:
 *   DATABASE_URL        — Postgres with pgvector (schema: rag-lab/db/schema.sql)
 *   OPENAI_API_KEY      — for embeddings
 *   AWS_S3_BUCKET_NAME  — the bucket the AI worker writes rag/ files to
 *
 * Event payload (sent by orchestrator):
 *   { videoId: string, uuid: string, title: string }
 *
 * IAM: s3:GetObject on rag/*
 */

const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
const { Client } = require('pg');
const { chunkTranscript } = require('./rag/chunk');

const DATABASE_URL    = process.env.DATABASE_URL;
const OPENAI_API_KEY  = process.env.OPENAI_API_KEY;
const EMBEDDING_MODEL = 'text-embedding-3-small';   // must match the backend's query embeddings
const EMBED_BATCH     = 100;                        // chunks per embeddings request

const s3 = new S3Client({ region: process.env.AWS_REGION || 'ap-south-1' });

async function readTranscript(bucket, uuid) {
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: `rag/${uuid}/transcript.json` }));
    return JSON.parse(await res.Body.transformToString());
  } catch (err) {
    if (err.name === 'NoSuchKey') return null;
    throw err;
  }
}

// One vector per text, in order. Batched: far fewer requests than one per chunk.
async function embed(texts) {
  const vectors = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH) {
    const res = await fetch('https://api.openai.com/v1/embeddings', {
      method:  'POST',
      headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body:    JSON.stringify({ model: EMBEDDING_MODEL, input: texts.slice(i, i + EMBED_BATCH) }),
      signal:  AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`Embeddings HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    vectors.push(...data.data.sort((a, b) => a.index - b.index).map(d => d.embedding));
  }
  return vectors;
}

// Delete-then-insert in one transaction: a re-run replaces the video's chunks,
// and a search never sees a half-written set.
async function replaceChunks(videoId, chunks, vectors) {
  const client = new Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    await client.query('begin');
    await client.query('delete from video_chunks where video_id = $1', [videoId]);
    if (chunks.length) {
      // One multi-row insert: one round trip per video instead of one per chunk
      const params = [];
      const rows = chunks.map((c, i) => {
        params.push(videoId, c.index, c.startSec, c.endSec, c.content, JSON.stringify(vectors[i]), EMBEDDING_MODEL);
        const p = i * 7;
        return `($${p + 1}, $${p + 2}, $${p + 3}, $${p + 4}, $${p + 5}, $${p + 6}::vector, $${p + 7})`;
      });
      await client.query(
        `insert into video_chunks (video_id, chunk_index, start_sec, end_sec, content, embedding, embedding_model)
         values ${rows.join(', ')}`,
        params,
      );
    }
    await client.query('commit');
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
}

exports.handler = async (event) => {
  const { videoId, uuid, title } = event;
  const bucket = process.env.AWS_S3_BUCKET_NAME;

  if (!videoId || !uuid) throw new Error('[RAG] videoId and uuid are required');
  if (!DATABASE_URL || !OPENAI_API_KEY) {
    console.warn('[RAG] DATABASE_URL or OPENAI_API_KEY not set — skipping');
    return { videoId, status: 'skipped' };
  }

  const transcript = await readTranscript(bucket, uuid);
  if (!transcript) {
    console.warn(`[RAG] No rag/${uuid}/transcript.json — nothing to index`);
    return { videoId, status: 'no_transcript' };
  }

  const chunks = chunkTranscript(transcript.segments ?? [], { title: title || 'Untitled video' });
  if (!chunks.length) {
    // No audio, music only, or transcription failed. Clear any rows from an
    // earlier run so the video doesn't answer from a stale transcript.
    await replaceChunks(videoId, [], []);
    console.log(`[RAG] ${videoId}: no speech to index (transcript status: ${transcript.status})`);
    return { videoId, status: 'no_speech', transcriptStatus: transcript.status };
  }

  const vectors = await embed(chunks.map(c => c.content));
  await replaceChunks(videoId, chunks, vectors);
  console.log(`[RAG] ${videoId}: indexed ${chunks.length} chunks (transcript status: ${transcript.status})`);
  return { videoId, status: 'indexed', chunks: chunks.length };
};
