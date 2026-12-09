-- CreateTable
CREATE TABLE "RemovedReplica" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "environmentId" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "removedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RemovedReplica_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "RemovedReplica_appId_idx" ON "RemovedReplica"("appId");

-- CreateIndex
CREATE INDEX "RemovedReplica_removedAt_idx" ON "RemovedReplica"("removedAt");

-- An App's Replica taken out in any way (its row deleted, or told to STOP, which a rollout deletes later) is listed for
-- 10 minutes, so the App's logs still read how it ended (src/server/runtime/runtime-client.ts `loggedReplicas`). It is
-- listed once, when it leaves: a follow that saw it go never sees it come back. Each listing drops the expired ones.
CREATE FUNCTION "replica_leaves_logs"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD."role" = 'APP' THEN
        DELETE FROM "RemovedReplica" WHERE "removedAt" < CURRENT_TIMESTAMP - INTERVAL '10 minutes';
        INSERT INTO "RemovedReplica" ("id", "appId", "environmentId", "serverId")
        VALUES (OLD."id", OLD."appId", OLD."environmentId", OLD."serverId")
        ON CONFLICT ("id") DO NOTHING;
    END IF;
    RETURN NULL;
END $$;

CREATE TRIGGER "replica_leaves_logs_on_delete"
    AFTER DELETE ON "replica"
    FOR EACH ROW WHEN (OLD."desiredState" <> 'STOP') EXECUTE FUNCTION "replica_leaves_logs"();

CREATE TRIGGER "replica_leaves_logs_on_stop"
    AFTER UPDATE OF "desiredState" ON "replica"
    FOR EACH ROW WHEN (NEW."desiredState" = 'STOP' AND OLD."desiredState" <> 'STOP')
    EXECUTE FUNCTION "replica_leaves_logs"();
