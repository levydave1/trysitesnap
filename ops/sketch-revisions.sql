CREATE TABLE IF NOT EXISTS sketch_revisions (
  record_id text PRIMARY KEY,
  notes text NOT NULL,
  attachment text,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'building', 'sending', 'sent', 'failed', 'check_delivery')),
  draft_url text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS sketch_revisions_queue_idx ON sketch_revisions (created_at)
WHERE status = 'queued';
