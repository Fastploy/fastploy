-- Nothing wrote either column since generation 2: a Server's public address is its observedPublicIpv4 and
-- entranceAddress, a Compute's its entranceAddresses.
ALTER TABLE "Compute" DROP COLUMN "publicIpv4";
ALTER TABLE "ComputeNode" DROP COLUMN "publicIpv4";
