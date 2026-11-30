ALTER TABLE `LoginRequest`
  ADD COLUMN `reviewedByName` VARCHAR(191) NULL,
  ADD COLUMN `reviewMode` ENUM('MANUAL', 'AUTO') NULL,
  ADD INDEX `LoginRequest_exam_history_idx` (`examId`, `createdAt`, `id`);
