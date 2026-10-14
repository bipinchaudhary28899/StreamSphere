'use strict';

// Step 3: data/<videoId>/transcript.json → chunks → embeddings → Postgres
//
//   npm run ingest -- <videoId> [--window 60] [--overlap 10]
//
// Re-running replaces that video's chunks, so you can change the chunker or the
// window size and ingest again. That's how you run experiments.

const fs   = require('fs');
const path = require('path');
const { parseArgs } = require('node:util');
const { chunkTranscript } = require('./chunk');
const { embed, EMBEDDING_MODEL } = require('./lib/openai');
const { pool, toVector } = require('./lib/db');

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { window: { type: 'string', default: '60' }, overlap: { type: 'string', default: '10' } },
  });
  const videoId = positionals[0];
  if (!videoId) {
    console.error('usage: npm run ingest -- <videoId> [--window 60] [--overlap 10]');
    process.exit(1);
  }
  const dir        = path.join(__dirname, 'data', videoId);
  const transcript = JSON.parse(fs.readFileSync(path.join(dir, 'transcript.json'), 'utf8'));
  const meta       = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));

  const chunks = chunkTranscript(transcript.segments, {
    title:      meta.title,
    windowSec:  Number(values.window),
    overlapSec: Number(values.overlap),
  });
  if (!chunks.length) {
    console.log('No chunks. Is the transcript empty?');
    return;
  }
  console.log(`${chunks.length} chunks from ${transcript.segments.length} segments ` +
    `(window ${values.window} s, overlap ${values.overlap} s). The first one:\n\n${chunks[0].content}\n`);

  const { vectors, tokens } = await embed(chunks.map((c) => c.content));
  console.log(`Embedded ${tokens} tokens (≈ $${(tokens / 1e6 * 0.02).toFixed(5)}). ` +
    `Each chunk is now ${vectors[0].length} numbers; chunk 0 starts ` +
    `[${vectors[0].slice(0, 4).map((n) => n.toFixed(4)).join(', ')}, …]`);

  // Delete-then-insert in one transaction: a re-run replaces the video's chunks,
  // and nobody ever sees a half-written set.
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('delete from video_chunks where video_id = $1', [videoId]);
    for (const [i, c] of chunks.entries()) {
      await client.query(
        `insert into video_chunks (video_id, chunk_index, start_sec, end_sec, content, embedding, embedding_model)
         values ($1, $2, $3, $4, $5, $6::vector, $7)`,
        [videoId, c.index, c.startSec, c.endSec, c.content, toVector(vectors[i]), EMBEDDING_MODEL],
      );
    }
    await client.query('commit');
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
  console.log(`\nStored in video_chunks. Next: npm run ask -- "your question" --video ${videoId}`);
}

main()
  .catch((err) => { console.error(err.message); process.exitCode = 1; })
  .finally(() => pool.end());
