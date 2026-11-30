SET @proctor_color_ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ExamProblem' AND COLUMN_NAME = 'balloonColor'
), 'SELECT 1', 'ALTER TABLE `ExamProblem` ADD COLUMN `balloonColor` VARCHAR(7) NULL');
PREPARE proctor_color_statement FROM @proctor_color_ddl;
EXECUTE proctor_color_statement;
DEALLOCATE PREPARE proctor_color_statement;
