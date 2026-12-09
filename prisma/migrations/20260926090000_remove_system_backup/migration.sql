-- The in-app System Backup is gone: encrypted off-host control-plane checkpoints replace it.
-- Its destination and last result lived in Parameter rows that nothing reads any more.
DELETE FROM "Parameter" WHERE "name" IN ('fpSystemBackupLocation', 'systemBackupLastResult');
