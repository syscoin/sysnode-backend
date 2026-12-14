-- The chain cursor is shared across watches. The alert itself is the outbox row.
CREATE TABLE guardian_watches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account TEXT NOT NULL,
  label TEXT NOT NULL,
  from_height INTEGER NOT NULL,
  genesis TEXT NOT NULL,
  prior_hash TEXT,
  UNIQUE (user_id, account)
);
CREATE INDEX guardian_accounts ON guardian_watches(account, from_height);

CREATE INDEX guardian_enrollment ON guardian_watches(from_height);

CREATE TABLE guardian_blocks (
  height INTEGER PRIMARY KEY,
  hash TEXT NOT NULL,
  finalized INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE guardian_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  watch_id INTEGER NOT NULL REFERENCES guardian_watches(id) ON DELETE CASCADE,
  height INTEGER NOT NULL,
  event TEXT NOT NULL,
  next_attempt INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX guardian_history ON guardian_alerts(watch_id, id);
CREATE INDEX guardian_rewind ON guardian_alerts(height);
CREATE INDEX guardian_delivery ON guardian_alerts(next_attempt) WHERE next_attempt IS NOT NULL;
