SET @late_admission_ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'LoginRequest' AND COLUMN_NAME = 'lateAdmission'
), 'SELECT 1', 'ALTER TABLE `LoginRequest` ADD COLUMN `lateAdmission` BOOLEAN NOT NULL DEFAULT FALSE');
PREPARE late_admission_statement FROM @late_admission_ddl;
EXECUTE late_admission_statement;
DEALLOCATE PREPARE late_admission_statement;
