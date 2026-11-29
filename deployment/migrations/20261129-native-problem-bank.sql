CREATE TABLE IF NOT EXISTS `NativeProblem` (
  `id` INTEGER NOT NULL AUTO_INCREMENT,
  `pid` VARCHAR(100) NULL,
  `title` VARCHAR(255) NOT NULL,
  `tags` JSON NOT NULL,
  `difficulty` INTEGER NOT NULL DEFAULT 0,
  `revisionId` VARCHAR(191) NULL,
  `archivedAt` DATETIME(3) NULL,
  `requestKey` VARCHAR(64) NULL,
  `requestHash` VARCHAR(64) NULL,
  `legacyDomain` VARCHAR(100) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  UNIQUE INDEX `NativeProblem_pid_key`(`pid`),
  UNIQUE INDEX `NativeProblem_revisionId_key`(`revisionId`),
  UNIQUE INDEX `NativeProblem_requestKey_key`(`requestKey`),
  INDEX `NativeProblem_archivedAt_updatedAt_idx`(`archivedAt`, `updatedAt`),
  PRIMARY KEY (`id`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `NativeProblemRevision` (
  `id` VARCHAR(191) NOT NULL,
  `problemId` INTEGER NOT NULL,
  `content` LONGTEXT NOT NULL,
  `config` JSON NOT NULL,
  `draft` JSON NULL,
  `score` INTEGER NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX `NativeProblemRevision_problemId_createdAt_idx`(`problemId`, `createdAt`),
  PRIMARY KEY (`id`),
  CONSTRAINT `NativeProblemRevision_problemId_fkey` FOREIGN KEY (`problemId`) REFERENCES `NativeProblem`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `NativeProblemFile` (
  `revisionId` VARCHAR(191) NOT NULL,
  `scope` VARCHAR(8) NOT NULL,
  `key` VARCHAR(64) NOT NULL,
  `name` VARCHAR(255) NOT NULL,
  `content` LONGBLOB NOT NULL,
  `size` INTEGER NOT NULL,
  PRIMARY KEY (`revisionId`, `scope`, `key`),
  CONSTRAINT `NativeProblemFile_revisionId_fkey` FOREIGN KEY (`revisionId`) REFERENCES `NativeProblemRevision`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET @sql = IF(
  EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='ExamProblem' AND column_name='nativeRevisionId'),
  'SELECT 1', 'ALTER TABLE `ExamProblem` ADD COLUMN `nativeRevisionId` VARCHAR(191) NULL'
);
PREPARE migration_statement FROM @sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

SET @sql = IF(
  EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='ProblemSubmission' AND column_name='nativeRevisionId'),
  'SELECT 1', 'ALTER TABLE `ProblemSubmission` ADD COLUMN `nativeRevisionId` VARCHAR(191) NULL'
);
PREPARE migration_statement FROM @sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

SET @sql = IF(
  EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='ProblemSubmission' AND column_name='judgeClaimedAt'),
  'SELECT 1', 'ALTER TABLE `ProblemSubmission` ADD COLUMN `judgeClaimedAt` DATETIME(3) NULL'
);
PREPARE migration_statement FROM @sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

SET @sql = IF(
  EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='ProblemSubmission' AND column_name='judgeWriteToken'),
  'SELECT 1', 'ALTER TABLE `ProblemSubmission` ADD COLUMN `judgeWriteToken` VARCHAR(36) NOT NULL DEFAULT '''''
);
PREPARE migration_statement FROM @sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;

SET @sql = IF(
  EXISTS(SELECT 1 FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='ProblemSubmission' AND index_name='ProblemSubmission_judgeAt_judgeClaimedAt_idx'),
  'SELECT 1', 'CREATE INDEX `ProblemSubmission_judgeAt_judgeClaimedAt_idx` ON `ProblemSubmission`(`judgeAt`, `judgeClaimedAt`)'
);
PREPARE migration_statement FROM @sql;
EXECUTE migration_statement;
DEALLOCATE PREPARE migration_statement;
