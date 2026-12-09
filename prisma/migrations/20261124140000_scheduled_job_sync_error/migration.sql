-- Why the Compute does not run an App's Scheduled jobs as saved.
ALTER TABLE "AppScheduledJob" ADD COLUMN "syncError" TEXT;
