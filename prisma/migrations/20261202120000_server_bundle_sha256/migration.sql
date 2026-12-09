-- The Server bundle a Server last installed (ADR 0034, decision 18), by the SHA-256 of its bundle.json, so a bundle of
-- the same version issued again by a later release, with a later expiry, is sent again.
ALTER TABLE "ComputeNode" ADD COLUMN "bundleSha256" TEXT;
