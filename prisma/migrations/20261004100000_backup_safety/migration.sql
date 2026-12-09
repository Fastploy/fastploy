-- A schedule whose Backups stopped arriving: its Compute is gone, or its runs never start or never end.
ALTER TYPE "AlertKind" ADD VALUE 'BACKUP_OVERDUE';
