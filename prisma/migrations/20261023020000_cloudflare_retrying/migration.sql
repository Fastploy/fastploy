-- A managed domain whose last Cloudflare sync failed once for a reason that usually passes, such as Cloudflare
-- not answering, shows "Retrying" until the next sync, rather than "Needs attention".

-- AlterTable
ALTER TABLE "Domain" ADD COLUMN "cloudflareRetrying" BOOLEAN NOT NULL DEFAULT false;
