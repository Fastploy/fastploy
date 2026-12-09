-- The Cloudflare zone a managed Domain sits in, whose name decides which hostnames Cloudflare's free certificate
-- covers. Domains managed before it existed look it up from the zone ID at their next record sync.
ALTER TABLE "Domain" ADD COLUMN "cloudflareZoneName" TEXT;
