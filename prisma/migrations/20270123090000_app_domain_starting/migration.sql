-- A started App's domains say it is starting until its Replicas are ready, rather than that it is stopped.
ALTER TABLE "AppDomain" DROP CONSTRAINT "AppDomain_status_check";
ALTER TABLE "AppDomain" ADD CONSTRAINT "AppDomain_status_check" CHECK ("status" IN ('PENDING_VERIFICATION', 'PENDING_DNS', 'ISSUING_CERTIFICATE', 'WAITING_FOR_DEPLOYMENT', 'APP_STOPPED', 'STARTING', 'ACTIVE', 'ERROR'));
