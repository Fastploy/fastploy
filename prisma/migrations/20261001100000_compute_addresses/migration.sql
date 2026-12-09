-- Built-in hostnames move under one label per Compute (web.<label>.<platform domain>), covered by one
-- wildcard record and certificate. Routes on the old one-label shape are removed; their Apps get a new
-- hostname when they are saved or deployed.
DELETE FROM "Route" WHERE "domainId" IS NULL;

ALTER TABLE "Compute" ADD COLUMN "addressLabel" TEXT;
CREATE UNIQUE INDEX "Compute_addressLabel_key" ON "Compute"("addressLabel");

-- Cloudflare's proxy is chosen per hostname on a Cloudflare-connected Domain, not per App or per Domain.
ALTER TABLE "Route" ADD COLUMN "cloudflareProxied" BOOLEAN NOT NULL DEFAULT false;
UPDATE "Route" r SET "cloudflareProxied" = d."cloudflareProxied"
FROM "Domain" d
WHERE r."domainId" = d.id AND d."cloudflareZoneId" IS NOT NULL
  -- Cloudflare's free edge certificate covers the domain and one label below it, nothing deeper.
  AND (r.hostname = d.name OR position('.' IN left(r.hostname, length(r.hostname) - length(d.name) - 1)) = 0);
ALTER TABLE "Domain" DROP COLUMN "cloudflareProxied";
ALTER TABLE "App" DROP COLUMN "cloudflareProtection";
