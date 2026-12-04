CREATE TABLE IF NOT EXISTS `FullRecordingArchive` (
  `id` VARCHAR(191) NOT NULL,
  `examId` VARCHAR(191) NOT NULL,
  `candidateId` VARCHAR(191) NOT NULL,
  `memberName` VARCHAR(191) NULL,
  `channel` ENUM('DESKTOP_SCREEN','DESKTOP_CAMERA','MOBILE_CAMERA','IDENTITY_PHOTO','ROOM_VIDEO','EVIDENCE_CLIP') NOT NULL,
  `windowStart` DATETIME(3) NOT NULL,
  `windowEnd` DATETIME(3) NOT NULL,
  `expiresAt` DATETIME(3) NOT NULL,
  `objectPath` VARCHAR(512) NOT NULL,
  `byteSize` BIGINT NOT NULL,
  `coverage` JSON NOT NULL,
  `sourceVersion` VARCHAR(191) NOT NULL,
  `updatedAt` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `FullRecordingArchive_objectPath_key` (`objectPath`),
  INDEX `FullRecordingArchive_exam_candidate_idx` (`examId`, `candidateId`, `channel`),
  INDEX `FullRecordingArchive_candidateId_idx` (`candidateId`),
  INDEX `FullRecordingArchive_expiry_idx` (`expiresAt`, `id`),
  CONSTRAINT `FullRecordingArchive_examId_fkey` FOREIGN KEY (`examId`) REFERENCES `Exam`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `FullRecordingArchive_candidateId_fkey` FOREIGN KEY (`candidateId`) REFERENCES `Candidate`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

SET @archived_column_ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'MediaSegment' AND COLUMN_NAME = 'fullArchivedAt'
), 'SELECT 1', 'ALTER TABLE `MediaSegment` ADD COLUMN `fullArchivedAt` DATETIME(3) NULL');
PREPARE archived_column_statement FROM @archived_column_ddl;
EXECUTE archived_column_statement;
DEALLOCATE PREPARE archived_column_statement;

SET @archived_index_ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'MediaSegment' AND INDEX_NAME = 'MediaSegment_full_archived_idx'
), 'SELECT 1', 'ALTER TABLE `MediaSegment` ADD INDEX `MediaSegment_full_archived_idx` (`fullArchivedAt`, `id`), ALGORITHM=INPLACE, LOCK=NONE');
PREPARE archived_index_statement FROM @archived_index_ddl;
EXECUTE archived_index_statement;
DEALLOCATE PREPARE archived_index_statement;
