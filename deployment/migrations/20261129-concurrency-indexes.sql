-- MySQL 8.4 / InnoDB. Additive indexes only; rerun in one session after a partial execution.
-- Online index builds still acquire metadata locks. Bound individual lock waits.
SET @proctor_previous_lock_wait = @@SESSION.lock_wait_timeout;
SET SESSION lock_wait_timeout = 10;

SET @proctor_index_ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ContestSubmission' AND INDEX_NAME = 'ContestSubmission_judge_order_idx'
), 'SELECT 1', 'ALTER TABLE `ContestSubmission` ADD INDEX `ContestSubmission_judge_order_idx` (`deferredJudge`, `hydroRecordId`, `createdAt`, `id`), ALGORITHM=INPLACE, LOCK=NONE');
PREPARE proctor_add_index FROM @proctor_index_ddl;
EXECUTE proctor_add_index;
DEALLOCATE PREPARE proctor_add_index;

SET @proctor_index_ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ProblemSubmission' AND INDEX_NAME = 'ProblemSubmission_judge_order_idx'
), 'SELECT 1', 'ALTER TABLE `ProblemSubmission` ADD INDEX `ProblemSubmission_judge_order_idx` (`judgeAt`, `createdAt`, `id`), ALGORITHM=INPLACE, LOCK=NONE');
PREPARE proctor_add_index FROM @proctor_index_ddl;
EXECUTE proctor_add_index;
DEALLOCATE PREPARE proctor_add_index;

SET @proctor_index_ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'OJLoginTicket' AND INDEX_NAME = 'OJLoginTicket_session_status_created_idx'
), 'SELECT 1', 'ALTER TABLE `OJLoginTicket` ADD INDEX `OJLoginTicket_session_status_created_idx` (`sessionId`, `status`, `createdAt`, `id`), ALGORITHM=INPLACE, LOCK=NONE');
PREPARE proctor_add_index FROM @proctor_index_ddl;
EXECUTE proctor_add_index;
DEALLOCATE PREPARE proctor_add_index;

SET @proctor_index_ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'Reaction' AND INDEX_NAME = 'Reaction_exam_candidate_status_window_idx'
), 'SELECT 1', 'ALTER TABLE `Reaction` ADD INDEX `Reaction_exam_candidate_status_window_idx` (`examId`, `candidateId`, `status`, `windowStart`), ALGORITHM=INPLACE, LOCK=NONE');
PREPARE proctor_add_index FROM @proctor_index_ddl;
EXECUTE proctor_add_index;
DEALLOCATE PREPARE proctor_add_index;

SET @proctor_index_ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'MediaSegment' AND INDEX_NAME = 'MediaSegment_candidate_overlap_idx'
), 'SELECT 1', 'ALTER TABLE `MediaSegment` ADD INDEX `MediaSegment_candidate_overlap_idx` (`examId`, `candidateId`, `deletedAt`, `channel`, `endedAt`), ALGORITHM=INPLACE, LOCK=NONE');
PREPARE proctor_add_index FROM @proctor_index_ddl;
EXECUTE proctor_add_index;
DEALLOCATE PREPARE proctor_add_index;

SET SESSION lock_wait_timeout = @proctor_previous_lock_wait;
