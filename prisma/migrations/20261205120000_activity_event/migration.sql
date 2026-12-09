-- Activity (ADR 0032, step 2 plan F9a): what someone did in an Organization through the API, written by the request
-- pipeline after a destructive or membership change and kept 90 days.

-- CreateTable
CREATE TABLE "activity_event" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "actorType" TEXT NOT NULL,
    "actorId" TEXT,
    "actorName" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "targetType" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "projectId" TEXT,
    "environmentId" TEXT,
    "appId" TEXT,
    "outcome" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "requestId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "activity_event_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "activity_event_organizationId_createdAt_idx" ON "activity_event"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "activity_event_appId_createdAt_idx" ON "activity_event"("appId", "createdAt");

-- CreateIndex
CREATE INDEX "activity_event_createdAt_idx" ON "activity_event"("createdAt");

-- AddForeignKey
ALTER TABLE "activity_event" ADD CONSTRAINT "activity_event_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

