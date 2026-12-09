-- A fastploy.yaml change to an App's Vault keys kept the hash of its old selection, which change polling never
-- replaced, so the App showed a Vault change after every deploy. Change polling hashes every App again within a
-- minute.
UPDATE "App" SET "vaultDigest" = NULL, "vaultDigestVersion" = NULL WHERE "vaultDigest" IS NOT NULL;
