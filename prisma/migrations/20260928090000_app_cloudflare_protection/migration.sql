-- The App's built-in hostnames go through Cloudflare.
ALTER TABLE "App" ADD COLUMN "cloudflareProtection" BOOLEAN NOT NULL DEFAULT false;
