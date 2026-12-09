-- Only the variables an App marks as used at build, or that the automatic rule picks, reach its builds.
ALTER TABLE "App" ADD COLUMN "buildVariableNames" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- The fingerprint of the build each Deployment runs, so an image is reused after its build Job expired.
ALTER TABLE "AppDeployment" ADD COLUMN "buildFingerprint" TEXT;
