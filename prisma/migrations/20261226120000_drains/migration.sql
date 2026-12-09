-- Drains before a Server's removal and its System update restarts (plan RT-57).
ALTER TABLE "ComputeNode" ADD COLUMN "drainingSince" TIMESTAMP(3),
ADD COLUMN "drainWaitingFor" TEXT;
