-- Server Agents report the checksum of the installed netclient binary, so maintenance can tell rebuilt
-- clients of one version apart and see a restored binary behind a stale version.
ALTER TABLE "ComputeNode" ADD COLUMN "netclientSha256" TEXT;
