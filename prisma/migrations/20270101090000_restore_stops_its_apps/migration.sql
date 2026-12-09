-- A Volume restore stops the Volume's Apps before it saves the Volume, so no write lands between the save and the swap,
-- and starts them again once it ended, each tick until their Server accepted every deploy.
ALTER TABLE "RestoreRun" ADD COLUMN "appIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    ADD COLUMN "appsStartedAt" TIMESTAMP(3);
