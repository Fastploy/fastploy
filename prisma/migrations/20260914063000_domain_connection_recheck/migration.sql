BEGIN;

-- READY previously required successful DNS, deployment and (when enabled) TLS checks.
UPDATE "AppDomain"
SET "dnsVerified" = true, "certificateReady" = true, "deploymentReady" = true
WHERE "status" = 'READY';

-- Recheck existing connections with the new independent checks on the next pass.
UPDATE "AppDomain" SET "lastVerifiedAt" = NULL WHERE "kind" = 'CUSTOM';

COMMIT;
