-- Failure detection and rescheduling (ADR 0034, plan RT-56): when the worker declared a Server lost, cleared once it
-- is back and has applied its current workloads document; and the Alert for an App that cannot leave a lost Server
-- by itself.
ALTER TABLE "ComputeNode" ADD COLUMN "lostAt" TIMESTAMP(3);

ALTER TYPE "AlertKind" ADD VALUE 'STUCK_ON_LOST_SERVER';
