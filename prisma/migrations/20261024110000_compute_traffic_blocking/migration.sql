-- Blocked addresses and countries for a Compute's Servers, web traffic only from Cloudflare, daily drop counts,
-- and the DB-IP Lite Country file the country ranges come from (docs/traffic-blocking.md).

-- CreateTable
CREATE TABLE "ComputeTrafficBlocking" (
    "computeId" TEXT NOT NULL,
    "countries" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "cloudflareOnly" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ComputeTrafficBlocking_pkey" PRIMARY KEY ("computeId")
);

-- CreateTable
CREATE TABLE "ComputeBlockedAddress" (
    "id" TEXT NOT NULL,
    "computeId" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "note" TEXT NOT NULL DEFAULT '',
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ComputeBlockedAddress_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ComputeBlockedTrafficDay" (
    "computeId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "source" TEXT NOT NULL,
    "packets" BIGINT NOT NULL,

    CONSTRAINT "ComputeBlockedTrafficDay_pkey" PRIMARY KEY ("computeId","day","source")
);

-- CreateTable
CREATE TABLE "IpCountryDataset" (
    "id" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "data" BYTEA NOT NULL,
    "sha256" TEXT NOT NULL,
    "rangeCount" INTEGER NOT NULL,
    "fetchedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IpCountryDataset_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ComputeBlockedAddress_computeId_address_key" ON "ComputeBlockedAddress"("computeId", "address");

-- AddForeignKey
ALTER TABLE "ComputeTrafficBlocking" ADD CONSTRAINT "ComputeTrafficBlocking_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ComputeBlockedAddress" ADD CONSTRAINT "ComputeBlockedAddress_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ComputeBlockedTrafficDay" ADD CONSTRAINT "ComputeBlockedTrafficDay_computeId_fkey" FOREIGN KEY ("computeId") REFERENCES "Compute"("id") ON DELETE CASCADE ON UPDATE CASCADE;
