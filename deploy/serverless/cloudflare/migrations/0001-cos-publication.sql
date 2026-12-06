CREATE TABLE IF NOT EXISTS dp_publication (
  feed TEXT PRIMARY KEY REFERENCES dp_feed(handle),
  head TEXT,
  capability TEXT,
  attempted_ms INTEGER NOT NULL DEFAULT 0
);
