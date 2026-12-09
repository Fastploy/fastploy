-- The open ports Fastploy meant to open when it scanned, so a port it closed since is not an exposure.
ALTER TABLE "ServerExposureScan" ADD COLUMN "intendedOpenTcpPorts" INTEGER[] DEFAULT ARRAY[]::INTEGER[];
