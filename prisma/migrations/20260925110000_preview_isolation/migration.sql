-- Pull request previews run in a Preview Environment, another Environment of the Project, and deploy with the
-- App's Preview variables instead of its variables. Previews created before ran in their App's Environment with
-- its variables, so they are queued for deletion (the App deletion reconciler removes them from their Compute),
-- and every App starts with previews off until someone chooses a Preview Environment.
UPDATE "App"
SET "deletionStatus" = 'PENDING', "deletionError" = NULL, "deletionRequestedAt" = CURRENT_TIMESTAMP
WHERE "previewSourceAppId" IS NOT NULL AND "deletionStatus" IS NULL;

-- AlterTable
ALTER TABLE "App" DROP COLUMN "previewsEnabled",
ADD COLUMN     "encryptedPreviewVariables" TEXT,
ADD COLUMN     "previewEnvironmentId" TEXT;

-- CreateIndex
CREATE INDEX "App_previewEnvironmentId_idx" ON "App"("previewEnvironmentId");

-- AddForeignKey
ALTER TABLE "App" ADD CONSTRAINT "App_previewEnvironmentId_fkey" FOREIGN KEY ("previewEnvironmentId") REFERENCES "Environment"("id") ON DELETE SET NULL ON UPDATE CASCADE;
