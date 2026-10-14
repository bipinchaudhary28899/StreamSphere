'use strict';

// Minimal OpenAI calls over fetch, using the same models as the AI worker Lambda.

const fs   = require('fs');
const path = require('path');

const EMBEDDING_MODEL = 'text-embedding-3-small';   // 1536 numbers per text
const CHAT_MODEL      = 'gpt-4o-mini';

async function call(endpoint, init) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('OPENAI_API_KEY is not set. Put it in rag-lab/.env (see .env.example).');
  const res = await fetch(`https://api.openai.com/v1/${endpoint}`, {
    ...init,
    headers: { Authorization: `Bearer ${key}`, ...init.headers },
  });
  if (!res.ok) throw new Error(`OpenAI ${endpoint} → HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

// Whisper with segment timestamps: the same request the AI worker makes per part
async function transcribe(audioPath) {
  const form = new FormData();
  form.append('file', new Blob([fs.readFileSync(audioPath)], { type: 'audio/mpeg' }), path.basename(audioPath));
  form.append('model', 'whisper-1');
  form.append('response_format', 'verbose_json');
  form.append('timestamp_granularities[]', 'segment');
  return call('audio/transcriptions', { method: 'POST', body: form });
}

// Many texts in, one vector per text out, in the same order. One request for
// the whole batch is far faster than one request per chunk.
async function embed(texts) {
  const data = await call('embeddings', {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ model: EMBEDDING_MODEL, input: texts }),
  });
  const vectors = data.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
  return { vectors, tokens: data.usage.total_tokens };
}

async function chat(messages, { model = CHAT_MODEL, maxTokens = 500 } = {}) {
  const data = await call('chat/completions', {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ model, messages, max_tokens: maxTokens, temperature: 0.2 }),
  });
  return { text: data.choices[0].message.content.trim(), usage: data.usage };
}

module.exports = { EMBEDDING_MODEL, CHAT_MODEL, transcribe, embed, chat };
