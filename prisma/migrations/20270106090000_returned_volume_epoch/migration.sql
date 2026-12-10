-- The epoch the lost Server's peers answer "moved" at, above any at which that Server was given the Volume.
ALTER TABLE "ReturnedVolume" ADD COLUMN "epoch" INTEGER NOT NULL DEFAULT 1;
