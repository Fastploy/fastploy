-- A Project being deleted shows how many of its Apps are gone, and why it is stuck when it is.
ALTER TABLE "Project" ADD COLUMN "deletionAppCount" INTEGER,
ADD COLUMN "deletionError" TEXT;
