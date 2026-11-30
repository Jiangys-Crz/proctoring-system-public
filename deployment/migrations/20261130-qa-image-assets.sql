CREATE TABLE IF NOT EXISTS `QaImageAsset` (
  `id` VARCHAR(36) NOT NULL,
  `examId` VARCHAR(191) NULL,
  `uploaderScope` VARCHAR(210) NOT NULL,
  `objectPath` VARCHAR(512) NOT NULL,
  `accessKeyHash` VARCHAR(64) NOT NULL,
  `storage` JSON NOT NULL,
  `expiresAt` DATETIME(3) NOT NULL,
  `availableAt` DATETIME(3) NULL,
  `attachedAt` DATETIME(3) NULL,
  `deletedAt` DATETIME(3) NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `QaImageAsset_objectPath_key` (`objectPath`),
  KEY `QaImageAsset_deletedAt_attachedAt_expiresAt_idx` (`deletedAt`, `attachedAt`, `expiresAt`),
  KEY `QaImageAsset_examId_deletedAt_idx` (`examId`, `deletedAt`),
  CONSTRAINT `QaImageAsset_examId_fkey` FOREIGN KEY (`examId`) REFERENCES `Exam` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
