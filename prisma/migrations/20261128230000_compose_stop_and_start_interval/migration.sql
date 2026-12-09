ALTER TABLE "App" ADD COLUMN "healthCheckStartIntervalSeconds" INTEGER NOT NULL DEFAULT 5,
ADD COLUMN "stopSignal" TEXT,
ADD COLUMN "stopGracePeriodSeconds" INTEGER;
