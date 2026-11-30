ALTER TABLE `MediaSegment`
  ADD COLUMN `fullRecording` BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN `incidentRecording` BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN `liveRecordingExpiresAt` DATETIME(3) NULL,
  ADD INDEX `MediaSegment_live_expiration_idx` (`deletedAt`, `liveRecordingExpiresAt`),
  ADD INDEX `MediaSegment_full_recording_idx` (`candidateId`, `fullRecording`, `deletedAt`, `startedAt`),
  ADD INDEX `MediaSegment_reaction_cache_age_idx` (`reactionCache`, `deletedAt`, `endedAt`);
