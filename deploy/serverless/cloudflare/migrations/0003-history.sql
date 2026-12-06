CREATE TABLE IF NOT EXISTS dp_history(
  feed TEXT PRIMARY KEY REFERENCES dp_feed(handle),
  body_key TEXT NOT NULL
);
ALTER TABLE dp_publication ADD COLUMN history_key TEXT;
