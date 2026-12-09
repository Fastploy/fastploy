-- Traffic protection per App: a rate limit per visitor, allowed addresses and security headers, which Traefik
-- applies; and the requests it refused, per App.

-- AlterTable
ALTER TABLE "App" ADD COLUMN "rateLimit" TEXT NOT NULL DEFAULT 'OFF',
ADD COLUMN "rateLimitAverage" INTEGER,
ADD COLUMN "rateLimitPeriod" TEXT NOT NULL DEFAULT 'SECOND',
ADD COLUMN "rateLimitBurst" INTEGER,
ADD COLUMN "rateLimitConcurrent" INTEGER,
ADD COLUMN "allowedAddresses" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "securityHeaders" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "AppMetric" ADD COLUMN "rateLimitedRequests" INTEGER,
ADD COLUMN "blockedRequests" INTEGER;
