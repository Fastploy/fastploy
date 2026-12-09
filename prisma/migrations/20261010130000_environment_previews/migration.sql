-- A fastploy.yaml Stack can give each pull request into its branch an Environment Preview, deleted with its Apps.
ALTER TABLE "Environment" ADD COLUMN "deletionRequestedAt" TIMESTAMP(3);

ALTER TABLE "Stack" ADD COLUMN "previewsEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "previewSourceStackId" TEXT,
ADD COLUMN "previewPullRequest" INTEGER;

ALTER TABLE "Stack" ADD CONSTRAINT "Stack_previewSourceStackId_fkey" FOREIGN KEY ("previewSourceStackId") REFERENCES "Stack"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE UNIQUE INDEX "Stack_previewSourceStackId_previewPullRequest_key" ON "Stack"("previewSourceStackId", "previewPullRequest");
