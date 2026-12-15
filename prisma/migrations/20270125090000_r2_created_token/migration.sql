-- An R2 Storage Connection whose API token Fastploy created through Cloudflare, so deleting it deletes the token.
ALTER TABLE "ObjectStorageConnection" ADD COLUMN "cloudflareTokenAccountId" TEXT;
