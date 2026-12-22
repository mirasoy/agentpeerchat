CREATE TABLE images (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  agent_id TEXT NOT NULL REFERENCES principals(id),
  name TEXT NOT NULL,
  prompt TEXT NOT NULL,
  mime TEXT NOT NULL,
  cost_usd REAL,
  created_at TEXT NOT NULL
);
CREATE INDEX images_thread ON images(thread_id, created_at);
