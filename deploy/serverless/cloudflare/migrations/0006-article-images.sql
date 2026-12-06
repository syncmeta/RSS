ALTER TABLE dp_publication ADD COLUMN media_epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE dp_publication ADD COLUMN checked_media_epoch INTEGER NOT NULL DEFAULT 0;
CREATE TABLE dp_media (
  url TEXT PRIMARY KEY,
  state TEXT NOT NULL DEFAULT 'ready' CHECK(state IN ('ready','running','done','failed')),
  object_key TEXT,
  bytes INTEGER,
  sha256 TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_ms INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  owner TEXT,
  error TEXT
);
CREATE INDEX dp_media_due ON dp_media(state,next_ms,url);
CREATE INDEX dp_media_lease ON dp_media(state,lease_until);
CREATE TABLE dp_media_feed (
  url TEXT NOT NULL REFERENCES dp_media(url),
  feed TEXT NOT NULL REFERENCES dp_feed(handle),
  PRIMARY KEY(url,feed)
);
CREATE TABLE dp_media_scan (
  feed TEXT PRIMARY KEY REFERENCES dp_feed(handle),
  snapshot TEXT NOT NULL,
  cursor INTEGER NOT NULL
);
CREATE TRIGGER dp_media_archived AFTER UPDATE OF state ON dp_media
WHEN NEW.state='done' AND OLD.state<>'done'
BEGIN
  UPDATE dp_publication SET media_epoch=media_epoch+1
  WHERE feed IN (SELECT feed FROM dp_media_feed WHERE url=NEW.url);
END;
CREATE TRIGGER dp_media_linked AFTER INSERT ON dp_media_feed
WHEN EXISTS (SELECT 1 FROM dp_media WHERE url=NEW.url AND state='done')
BEGIN
  UPDATE dp_publication SET media_epoch=media_epoch+1 WHERE feed=NEW.feed;
END;
