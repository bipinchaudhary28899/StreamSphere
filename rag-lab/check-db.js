'use strict';

// Checks that the database in the backend's DATABASE_URL is ready for Ask:
// reachable, encrypted, pgvector installed, video_chunks and its index present.
// Prints the host and user, never the password.
//
//   npm run db:check     (reads DATABASE_URL from stream-sphere-backend/.env)

const { Client } = require('pg');

// Common failures and what to change in the URL
const HINTS = [
  [/self[- ]signed certificate/i, 'Add ?sslmode=no-verify to the end of the URL (still encrypted; the certificate just isn\'t checked).'],
  [/tenant or user not found/i, 'Wrong pooler host for this project, or the user isn\'t postgres.<project-ref>. Copy both from Supabase → Connect → Transaction pooler.'],
  [/password authentication failed/i, 'Wrong password, or an @ in it isn\'t written as %40.'],
  [/ENOTFOUND|getaddrinfo/i, 'The host name is wrong. Copy it from Supabase → Connect.'],
  [/ENETUNREACH|EHOSTUNREACH/i, 'This is likely the direct (IPv6-only) host. Use the Transaction pooler string instead.'],
  [/timeout|ETIMEDOUT|ECONNREFUSED/i, 'Couldn\'t reach the server. Check the host and port, and whether the project is paused (free projects pause after a week idle).'],
];

const mark = (ok) => (ok ? '✓' : '✗');

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('✗ DATABASE_URL is empty in stream-sphere-backend/.env');
    process.exit(1);
  }

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    console.error('✗ DATABASE_URL isn\'t a valid URL. Is an @ in the password written as %40?');
    process.exit(1);
  }
  console.log(`Connecting to ${parsed.hostname}:${parsed.port || 5432}${parsed.pathname} ` +
    `as ${decodeURIComponent(parsed.username)}…`);

  const client = new Client({ connectionString: url, connectionTimeoutMillis: 10_000 });
  try {
    await client.connect();
  } catch (err) {
    const hint = HINTS.find(([pattern]) => pattern.test(`${err.message} ${err.code ?? ''}`));
    console.error(`✗ Couldn't connect: ${err.message}`);
    if (hint) console.error(`  → ${hint[1]}`);
    process.exit(1);
  }

  // Encryption matters across the internet, not to a database on this machine
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  const encrypted = client.connection.stream.encrypted === true;
  const { rows: [db] } = await client.query(`
    select current_setting('server_version') as server,
           (select extversion from pg_extension where extname = 'vector') as pgvector,
           to_regclass('public.video_chunks') is not null as has_table,
           exists (select 1 from pg_indexes
                    where tablename = 'video_chunks' and indexdef ilike '%using hnsw%') as has_index`);
  const chunks = db.has_table
    ? (await client.query('select count(*)::int as n, count(distinct video_id)::int as videos from video_chunks')).rows[0]
    : null;
  await client.end();

  console.log(`${mark(true)} Connected (Postgres ${db.server})`);
  if (local) {
    console.log(`${mark(true)} Local database, so encryption isn't needed`);
  } else {
    console.log(`${mark(encrypted)} Connection encrypted${encrypted ? '' : ' — add ?sslmode=no-verify (or stricter) to the URL'}`);
  }
  console.log(`${mark(db.pgvector)} pgvector ${db.pgvector ?? 'not installed — run rag-lab/db/schema.sql'}`);
  console.log(`${mark(db.has_table)} video_chunks table${db.has_table ? `: ${chunks.n} chunks from ${chunks.videos} videos` : ' missing — run rag-lab/db/schema.sql'}`);
  console.log(`${mark(db.has_index)} HNSW search index${db.has_index ? '' : ' missing — run rag-lab/db/schema.sql'}`);

  if (!((encrypted || local) && db.pgvector && db.has_table && db.has_index)) process.exit(1);
  console.log(local
    ? '\nReady for local development. Vercel and the Lambdas need a hosted database instead.'
    : '\nReady. Use this same URL for Vercel and the indexer Lambda.');
}

main().catch((err) => { console.error(`✗ ${err.message}`); process.exit(1); });
