-- A stopped App's domains say so, rather than asking for a deploy.
ALTER TABLE "AppDomain" DROP CONSTRAINT "AppDomain_status_check";
ALTER TABLE "AppDomain" ADD CONSTRAINT "AppDomain_status_check" CHECK ("status" IN ('PENDING_VERIFICATION', 'PENDING_DNS', 'ISSUING_CERTIFICATE', 'WAITING_FOR_DEPLOYMENT', 'APP_STOPPED', 'ACTIVE', 'ERROR'));
