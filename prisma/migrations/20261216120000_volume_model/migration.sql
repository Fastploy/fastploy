-- One kind of Volume, on one Server (ADR 0034, plan RT-42). The Kubernetes volumes these rows described are gone, so
-- every Volume starts without a Server and gets one, with a new image, when its App is next placed.
ALTER TABLE "AppVolume" DROP COLUMN "movingSince",
DROP COLUMN "storageType",
ADD COLUMN     "handle" TEXT NOT NULL DEFAULT gen_random_uuid()::text,
ADD COLUMN     "serverId" TEXT,
ADD COLUMN     "state" TEXT NOT NULL DEFAULT 'PENDING',
ADD COLUMN     "stateError" TEXT,
ADD COLUMN     "imageSize" INTEGER;

ALTER TABLE "AppVolume" ALTER COLUMN "handle" DROP DEFAULT;

-- CreateTable
CREATE TABLE "VolumeDeletion" (
    "handle" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "sizeBytes" BIGINT NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VolumeDeletion_pkey" PRIMARY KEY ("handle")
);

-- CreateIndex
CREATE INDEX "VolumeDeletion_serverId_idx" ON "VolumeDeletion"("serverId");

-- CreateIndex
CREATE UNIQUE INDEX "AppVolume_handle_key" ON "AppVolume"("handle");

-- AddForeignKey
ALTER TABLE "AppVolume" ADD CONSTRAINT "AppVolume_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "ComputeNode"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VolumeDeletion" ADD CONSTRAINT "VolumeDeletion_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "ComputeNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A Volume deleted in any way (its row, its App's, its Project's) leaves its image to delete on its Server. The image
-- takes its size rounded to the 300 MiB XFS minimum (agent/internal/volumes/image/size.go) until it is gone.
CREATE FUNCTION "app_volume_leaves_deletion"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD."serverId" IS NOT NULL THEN
        INSERT INTO "VolumeDeletion" ("handle", "serverId", "sizeBytes")
        VALUES (OLD."handle", OLD."serverId", GREATEST(COALESCE(OLD."imageSize", OLD."size")::BIGINT * 1048576, 314572800))
        ON CONFLICT ("handle") DO NOTHING;
    END IF;
    RETURN OLD;
END $$;

CREATE TRIGGER "AppVolume_leaves_deletion"
    AFTER DELETE ON "AppVolume"
    FOR EACH ROW EXECUTE FUNCTION "app_volume_leaves_deletion"();
