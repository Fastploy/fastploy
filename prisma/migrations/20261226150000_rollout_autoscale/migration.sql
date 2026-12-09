-- Autoscaling on the runtime (plan RT-33): each rollout keeps the range and CPU target it opened with.
ALTER TABLE "rollout" ADD COLUMN "autoscaleMinReplicas" INTEGER,
ADD COLUMN "autoscaleMaxReplicas" INTEGER,
ADD COLUMN "autoscaleCpuPercent" INTEGER;
