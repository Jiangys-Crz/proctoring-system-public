SET @monitor_alert_people_ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'Alert' AND INDEX_NAME = 'Alert_monitor_people_idx'
), 'SELECT 1', 'ALTER TABLE `Alert` ADD INDEX `Alert_monitor_people_idx` (`examId`, `candidateId`, `acknowledgedAt`, `createdAt`), ALGORITHM=INPLACE, LOCK=NONE');
PREPARE monitor_alert_people_statement FROM @monitor_alert_people_ddl;
EXECUTE monitor_alert_people_statement;
DEALLOCATE PREPARE monitor_alert_people_statement;
