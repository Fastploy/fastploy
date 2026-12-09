-- Live status reads PostgreSQL (plan RT-54): a Compute's status follows its Servers' sessions and heartbeats, so the
-- watch registry's record of its Kubernetes probe goes, and the runtime heartbeat brings the Server's pressure.
DROP TABLE "ComputeWatchState";

ALTER TABLE "server_event_cursor"
    ADD COLUMN "memoryPressure" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "diskPressure" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "pidPressure" BOOLEAN NOT NULL DEFAULT false;
