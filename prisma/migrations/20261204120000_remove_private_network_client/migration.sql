-- Generation 1's managed private network is gone (RT-8a of ADR 0034): its allocations, the enrollment keys behind
-- setup codes, the client version each Server reported, and the client's unfinished updates.
DELETE FROM "AgentUpdateTask" WHERE "component" = 'netclient';
-- A run still on the client starts over from its preflight, which picks the components still pending.
UPDATE "maintenance_run" SET "component" = NULL, "state" = 'PREFLIGHT', "phase" = 'PREFLIGHT'
    WHERE "component" = 'NETCLIENT' AND "state" NOT IN ('COMPLETED', 'SKIPPED', 'FAILED');
UPDATE "maintenance_run" SET "component" = NULL WHERE "component" = 'NETCLIENT';

DROP TABLE "ComputeMesh";

ALTER TABLE "ComputeRegistrationToken"
    DROP COLUMN "encryptedNetmakerEnrollmentKeyId",
    DROP COLUMN "encryptedNetmakerEnrollmentToken",
    DROP COLUMN "netmakerEnrollmentIssuedAt";

ALTER TABLE "ComputeNode"
    DROP COLUMN "netclientVersion",
    DROP COLUMN "netclientSha256";
