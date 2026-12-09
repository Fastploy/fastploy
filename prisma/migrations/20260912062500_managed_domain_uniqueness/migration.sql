-- Pending custom hostnames may overlap; managed names remain exclusive.
CREATE UNIQUE INDEX "AppDomain_managed_hostname_key" ON "AppDomain"("hostname") WHERE "kind" = 'MANAGED';
