-- RAG lab schema. Applied automatically the first time the container starts.
-- After editing it, run `npm run db:reset` (this deletes all stored chunks).

create extension if not exists vector;

-- One row per chunk: a ~60 s window of one video, plus its embedding.
create table video_chunks (
  id              bigserial primary key,
  video_id        text not null,
  chunk_index     int  not null,
  start_sec       real not null,
  end_sec         real not null,
  content         text not null,           -- exactly the text that was embedded
  embedding       vector(1536) not null,   -- text-embedding-3-small
  embedding_model text not null,
  -- Its btree index starts with video_id, so it also serves "ask this video":
  -- an exact search over that one video's chunks. No separate index needed.
  unique (video_id, chunk_index)
);

-- "Ask all videos": approximate nearest-neighbour search by cosine distance
create index video_chunks_embedding_idx on video_chunks using hnsw (embedding vector_cosine_ops);

-- Supabase serves every public table through its web API to anyone with the
-- (public) publishable key. Row-level security with no policies shuts that off;
-- the backend and indexer connect as the table's owner, which RLS doesn't apply to.
alter table video_chunks enable row level security;
