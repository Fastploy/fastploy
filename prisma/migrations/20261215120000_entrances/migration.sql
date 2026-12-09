-- Entrances and their DNS (ADR 0034 decisions 27 and 34, plan RT-40): every Server is an entrance by default, so an
-- Apps Server takes the Web traffic role too; the Compute keeps the addresses its records list, and each Server where
-- it is listed and when it left; the outside probe's TCP results are null until tried.
ALTER TABLE "ComputeNode" ALTER COLUMN "roles" SET DEFAULT ARRAY['general', 'ingress']::TEXT[];
UPDATE "ComputeNode" SET "roles" = array_append("roles", 'ingress')
    WHERE 'general' = ANY("roles") AND NOT 'ingress' = ANY("roles");
ALTER TABLE "ComputeNode" ADD COLUMN "entranceAddress" TEXT,
    ADD COLUMN "entranceLeftAt" TIMESTAMP(3);

ALTER TABLE "Compute" ADD COLUMN "entranceAddresses" TEXT[] DEFAULT ARRAY[]::TEXT[],
    ADD COLUMN "entranceDnsPending" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "ServerReachabilityProbe" ALTER COLUMN "tcp80" DROP NOT NULL,
    ALTER COLUMN "tcp80" DROP DEFAULT,
    ALTER COLUMN "tcp443" DROP NOT NULL,
    ALTER COLUMN "tcp443" DROP DEFAULT;
