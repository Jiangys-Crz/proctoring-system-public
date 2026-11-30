CREATE TABLE IF NOT EXISTS `ContestSubmissionAnswerFile` (
  `submissionId` VARCHAR(191) NOT NULL,
  `name` VARCHAR(255) NOT NULL,
  `content` LONGBLOB NOT NULL,
  PRIMARY KEY (`submissionId`),
  CONSTRAINT `ContestSubmissionAnswerFile_submissionId_fkey`
    FOREIGN KEY (`submissionId`) REFERENCES `ContestSubmission` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `ProblemSubmissionAnswerFile` (
  `submissionId` VARCHAR(191) NOT NULL,
  `name` VARCHAR(255) NOT NULL,
  `content` LONGBLOB NOT NULL,
  PRIMARY KEY (`submissionId`),
  CONSTRAINT `ProblemSubmissionAnswerFile_submissionId_fkey`
    FOREIGN KEY (`submissionId`) REFERENCES `ProblemSubmission` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
