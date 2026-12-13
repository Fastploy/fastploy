-- When someone last stopped the App, which a stopped App's status reads from.
ALTER TABLE "App" ADD COLUMN "stoppedAt" TIMESTAMP(3);
