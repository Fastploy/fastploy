-- AlterTable
ALTER TABLE "Stack"
ADD COLUMN "desiredState" TEXT NOT NULL DEFAULT 'RUNNING',
ADD COLUMN "lifecycleStatus" TEXT NOT NULL DEFAULT 'IDLE',
ADD COLUMN "lifecycleError" TEXT;

-- CreateTable
CREATE TABLE "StackLifecycleOperation" (
    "id" TEXT NOT NULL,
    "stackId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "requestedDesiredState" TEXT NOT NULL,
    "confirmationName" TEXT,
    "errorMessage" TEXT,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StackLifecycleOperation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "StackLifecycleOperation_stackId_createdAt_idx" ON "StackLifecycleOperation"("stackId", "createdAt");

-- CreateIndex
CREATE INDEX "StackLifecycleOperation_status_createdAt_idx" ON "StackLifecycleOperation"("status", "createdAt");

-- AddForeignKey
ALTER TABLE "StackLifecycleOperation" ADD CONSTRAINT "StackLifecycleOperation_stackId_fkey" FOREIGN KEY ("stackId") REFERENCES "Stack"("id") ON DELETE CASCADE ON UPDATE CASCADE;
