-- Until when a run goes on without a word from the client that follows it. Null for a run no client has to follow.

-- AlterTable
ALTER TABLE "AppJobRun" ADD COLUMN     "followedUntil" TIMESTAMP(3);
