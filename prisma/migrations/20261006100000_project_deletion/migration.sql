-- A Project is deleted in the background: its Apps first, then the Project (the App deletion reconciler).
ALTER TABLE "Project" ADD COLUMN "deletionRequestedAt" TIMESTAMP(3);
