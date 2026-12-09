-- Match the maintenance checks to every value the code writes: Agent and certificate components,
-- skipped runs, and releases that passed their canary or were cancelled.
ALTER TABLE "maintenance_release" DROP CONSTRAINT "maintenance_release_state_check";
ALTER TABLE "maintenance_release" ADD CONSTRAINT "maintenance_release_state_check" CHECK ("state" IN ('DRAFT', 'RUNNING', 'PAUSED', 'CANARY_PASSED', 'COMPLETED', 'FAILED', 'CANCELLED'));
ALTER TABLE "maintenance_run" DROP CONSTRAINT "maintenance_run_state_check";
ALTER TABLE "maintenance_run" ADD CONSTRAINT "maintenance_run_state_check" CHECK ("state" IN ('QUEUED', 'PREFLIGHT', 'BACKUP', 'UPGRADING', 'VERIFYING', 'WAITING_AGENT', 'COMPLETED', 'SKIPPED', 'FAILED'));
ALTER TABLE "maintenance_run" DROP CONSTRAINT "maintenance_run_component_check";
ALTER TABLE "maintenance_run" ADD CONSTRAINT "maintenance_run_component_check" CHECK ("component" IN ('NODE_AGENT', 'NETCLIENT', 'COMPUTE_AGENT', 'K3S', 'LONGHORN', 'CERT_MANAGER'));
