-- A staged Compute Agent is activated right before its planned restart instead of when it is downloaded.
ALTER TYPE "AgentUpdateStatus" ADD VALUE 'ACTIVATE_PENDING';
ALTER TYPE "AgentUpdateStatus" ADD VALUE 'ACTIVATED';

-- Server Agents report the private network client version so maintenance can update it.
ALTER TABLE "ComputeNode" ADD COLUMN "netclientVersion" TEXT;
