-- "Server low on Volume space" (ADR 0031 2.11, drill DR-21): a Server whose volume filesystem has less than a quarter
-- free, before Volume Backups and restore points are refused at 20% and restore points are deleted at 10%.

-- AlterEnum
ALTER TYPE "AlertKind" ADD VALUE 'SERVER_VOLUME_SPACE_LOW';
