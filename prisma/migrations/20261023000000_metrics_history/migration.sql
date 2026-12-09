-- Usage history for Servers and Apps: the metrics collector writes one row per Server and App every minute and
-- rolls them up into coarser resolutions, each kept as long as the chart range that reads it.

-- CreateEnum
CREATE TYPE "MetricResolution" AS ENUM ('MINUTE', 'FIVE_MINUTES', 'FIFTEEN_MINUTES', 'HOUR', 'SIX_HOURS');

-- CreateTable
CREATE TABLE "ServerMetric" (
    "computeId" TEXT NOT NULL,
    "serverName" TEXT NOT NULL,
    "resolution" "MetricResolution" NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "cpuCores" DOUBLE PRECISION NOT NULL,
    "cpuCoresMax" DOUBLE PRECISION NOT NULL,
    "cpuCapacity" DOUBLE PRECISION NOT NULL,
    "memoryBytes" DOUBLE PRECISION NOT NULL,
    "memoryBytesMax" DOUBLE PRECISION NOT NULL,
    "memoryCapacity" DOUBLE PRECISION NOT NULL,
    "diskUsedBytes" DOUBLE PRECISION NOT NULL,
    "diskCapacity" DOUBLE PRECISION NOT NULL,
    "networkInBytesPerSecond" DOUBLE PRECISION NOT NULL,
    "networkOutBytesPerSecond" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "ServerMetric_pkey" PRIMARY KEY ("computeId","serverName","resolution","at")
);

-- CreateTable
CREATE TABLE "AppMetric" (
    "appId" TEXT NOT NULL,
    "resolution" "MetricResolution" NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "cpuCores" DOUBLE PRECISION NOT NULL,
    "cpuCoresMax" DOUBLE PRECISION NOT NULL,
    "memoryBytes" DOUBLE PRECISION NOT NULL,
    "memoryBytesMax" DOUBLE PRECISION NOT NULL,
    "networkInBytesPerSecond" DOUBLE PRECISION NOT NULL,
    "networkOutBytesPerSecond" DOUBLE PRECISION NOT NULL,
    "replicas" DOUBLE PRECISION NOT NULL,
    "restarts" INTEGER NOT NULL,
    "volumeUsedBytes" DOUBLE PRECISION,
    "requests" INTEGER,
    "responses2xx" INTEGER,
    "responses3xx" INTEGER,
    "responses4xx" INTEGER,
    "responses5xx" INTEGER,
    "responseSecondsSum" DOUBLE PRECISION,
    "responseP95Seconds" DOUBLE PRECISION,

    CONSTRAINT "AppMetric_pkey" PRIMARY KEY ("appId","resolution","at")
);

-- CreateIndex
CREATE INDEX "ServerMetric_resolution_at_idx" ON "ServerMetric"("resolution", "at");

-- CreateIndex
CREATE INDEX "AppMetric_resolution_at_idx" ON "AppMetric"("resolution", "at");

-- AddForeignKey
ALTER TABLE "ServerMetric" ADD CONSTRAINT "ServerMetric_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppMetric" ADD CONSTRAINT "AppMetric_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE;

