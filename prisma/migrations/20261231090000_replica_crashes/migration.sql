-- The Agent counts a Replica's crashes in a row, which a Server's restart starts again at 0, so a reboot alone never
-- opens "Replicas keep crashing".
ALTER TABLE "replica" ADD COLUMN "crashes" INTEGER NOT NULL DEFAULT 0;
