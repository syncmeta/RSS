ALTER TABLE dp_translation ADD COLUMN review_reason TEXT;
ALTER TABLE dp_translation ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE dp_translation ADD COLUMN next_attempt_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE dp_publication ADD COLUMN translation_epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE dp_publication ADD COLUMN checked_translation_epoch INTEGER NOT NULL DEFAULT 0;
