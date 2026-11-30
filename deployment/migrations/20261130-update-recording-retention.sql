SET @proctor_retention_ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ReactionConfig'
    AND COLUMN_NAME = 'retentionDays' AND COLUMN_DEFAULT = '15'
), 'SELECT 1', 'ALTER TABLE `ReactionConfig` ALTER COLUMN `retentionDays` SET DEFAULT 15');
PREPARE proctor_retention_statement FROM @proctor_retention_ddl;
EXECUTE proctor_retention_statement;
DEALLOCATE PREPARE proctor_retention_statement;

SET @proctor_retention_ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'Reaction' AND INDEX_NAME = 'Reaction_recording_expiration_idx'
), 'SELECT 1', 'ALTER TABLE `Reaction` ADD INDEX `Reaction_recording_expiration_idx` (`expiresAt`, `status`)');
PREPARE proctor_retention_statement FROM @proctor_retention_ddl;
EXECUTE proctor_retention_statement;
DEALLOCATE PREPARE proctor_retention_statement;

-- Keep the data backfill once-only even if db:push runs on every start. An
-- administrator may deliberately choose 30 days again after this transition.
START TRANSACTION;
INSERT IGNORE INTO `SystemSetting` (`key`, `value`, `updatedAt`)
VALUES ('migration.recording-retention-15', JSON_OBJECT('applied', TRUE), CURRENT_TIMESTAMP(3));
SET @proctor_retention_backfill = ROW_COUNT() = 1;

UPDATE `MediaSegment`
SET `liveRecordingExpiresAt` = TIMESTAMPADD(DAY, 15, CASE
  WHEN `liveRecordingExpiresAt` IS NULL THEN LEAST(COALESCE(`endedAt`, `startedAt`), `receivedAt`)
  ELSE `endedAt` END)
WHERE @proctor_retention_backfill AND `deletedAt` IS NULL
  AND (`channel` IN ('DESKTOP_SCREEN', 'DESKTOP_CAMERA', 'MOBILE_CAMERA')
    OR (`channel` = 'EVIDENCE_CLIP' AND `objectPath` REGEXP '[.](mp4|webm)([?#]|$)'))
  AND (`liveRecordingExpiresAt` IS NULL OR `liveRecordingExpiresAt` = TIMESTAMPADD(DAY, 7, `endedAt`));

-- Old workers could leave direct alert references to expired segments, which
-- blocked physical deletion. Keep the alert itself and release its video.
UPDATE `Alert` a JOIN `MediaSegment` m ON m.examId = a.examId AND m.objectPath = a.evidencePath
SET a.evidencePath = NULL
WHERE @proctor_retention_backfill AND m.deletedAt IS NOT NULL AND m.liveRecordingExpiresAt IS NOT NULL;

-- Recalculate old default-based Reaction deadlines from the same event
-- timestamp. Keep custom non-default deadlines and fill missing legacy ones.
UPDATE `Reaction` r LEFT JOIN `ReactionConfig` c ON c.examId = r.examId
SET r.expiresAt = TIMESTAMPADD(DAY, COALESCE(NULLIF(c.retentionDays, 30), 15), r.submissionObservedAt)
WHERE @proctor_retention_backfill AND r.status <> 'EXPIRED' AND (
  r.expiresAt IS NULL OR ((c.retentionDays = 30 OR c.retentionDays IS NULL)
  AND r.expiresAt = TIMESTAMPADD(DAY, 30, r.submissionObservedAt))
);

UPDATE `ReactionConfig` SET `retentionDays` = 15
WHERE @proctor_retention_backfill AND `retentionDays` = 30;
COMMIT;
