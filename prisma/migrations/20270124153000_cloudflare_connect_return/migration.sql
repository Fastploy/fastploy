-- Connecting Cloudflare from an App's Add custom domain dialog returns to that App, not to Integrations.
ALTER TABLE "CloudflareConnectRequest" ADD COLUMN "returnPath" TEXT;
