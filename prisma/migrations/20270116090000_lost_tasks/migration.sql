-- Whether a task may have run without its Server knowing how it ended.

-- AlterTable
ALTER TABLE "task" ADD COLUMN     "lost" BOOLEAN NOT NULL DEFAULT false;
