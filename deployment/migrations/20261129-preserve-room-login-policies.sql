-- Preserve effective room overrides from old snapshots before removing their runtime lookup.
-- An explicit local policy already stored in SystemSetting takes precedence.
INSERT INTO `SystemSetting` (`key`, `value`, `updatedAt`, `createdAt`)
SELECT CONCAT('room-login-ip:', room.examId, ':', room.id),
       JSON_OBJECT('enabled', JSON_EXTRACT(item.payload, '$.ipLoginRestrictionEnabled')),
       CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3)
FROM `PlatformSyncItem` item
INNER JOIN `ExamRoom` room ON room.id = item.localId
INNER JOIN `Exam` exam ON exam.id = room.examId AND exam.examCode = item.scope
WHERE item.kind = 'ROOM' AND item.deleted = 0
  AND JSON_TYPE(JSON_EXTRACT(item.payload, '$.ipLoginRestrictionEnabled')) = 'BOOLEAN'
ON DUPLICATE KEY UPDATE `key` = `SystemSetting`.`key`;
