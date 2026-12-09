-- The digest an image App's Deployment runs, so restarts and roll backs run exactly that image.
ALTER TABLE "AppDeployment" ADD COLUMN "imageDigest" TEXT;
