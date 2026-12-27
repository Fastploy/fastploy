-- A Volume grows by itself up to this size, in MB.
ALTER TABLE "AppVolume" ADD COLUMN "maxSize" INTEGER NOT NULL DEFAULT 102400;
