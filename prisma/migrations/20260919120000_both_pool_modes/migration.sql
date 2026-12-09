-- Transaction and session poolers now run side by side, so there is no mode to choose.
ALTER TABLE "App" DROP COLUMN IF EXISTS "connectionPoolMode";
