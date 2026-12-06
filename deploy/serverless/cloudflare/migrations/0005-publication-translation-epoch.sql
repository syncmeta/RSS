CREATE INDEX dp_revision_by_content_hash ON dp_revision(content_hash,feed);
CREATE INDEX dp_translation_by_output ON dp_translation(output_key) WHERE output_key IS NOT NULL;

-- Archive availability and the translation's output pointer can change in either order.
CREATE TRIGGER dp_publication_archived_insert AFTER INSERT ON dp_archive
WHEN NEW.state='done'
BEGIN
  UPDATE dp_publication SET translation_epoch=translation_epoch+1 WHERE feed IN (
    SELECT r.feed FROM dp_translation t JOIN dp_revision r USING(content_hash) WHERE t.output_key=NEW.object_key
  );
END;

CREATE TRIGGER dp_publication_archive_state AFTER UPDATE OF state ON dp_archive
WHEN (NEW.state='done')<>(OLD.state='done')
BEGIN
  UPDATE dp_publication SET translation_epoch=translation_epoch+1 WHERE feed IN (
    SELECT r.feed FROM dp_translation t JOIN dp_revision r USING(content_hash) WHERE t.output_key=NEW.object_key
  );
END;

CREATE TRIGGER dp_publication_translation_insert AFTER INSERT ON dp_translation
WHEN EXISTS (SELECT 1 FROM dp_archive WHERE object_key=NEW.output_key AND state='done')
BEGIN
  UPDATE dp_publication SET translation_epoch=translation_epoch+1 WHERE feed IN (
    SELECT feed FROM dp_revision WHERE content_hash=NEW.content_hash
  );
END;

CREATE TRIGGER dp_publication_translation_output AFTER UPDATE OF output_key ON dp_translation
WHEN NEW.output_key IS NOT OLD.output_key
 AND EXISTS (SELECT 1 FROM dp_archive WHERE object_key IN (NEW.output_key,OLD.output_key) AND state='done')
BEGIN
  UPDATE dp_publication SET translation_epoch=translation_epoch+1 WHERE feed IN (
    SELECT feed FROM dp_revision WHERE content_hash=NEW.content_hash
  );
END;

-- Recheck publications once for translations archived before these triggers existed.
UPDATE dp_publication SET translation_epoch=translation_epoch+1;
