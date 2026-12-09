-- The image reference each Deployment of an image App ran, for its history and roll backs.
ALTER TABLE "AppDeployment" ADD COLUMN "image" TEXT;

-- A fastploy.yaml service's `image:` when it was last applied. The App keeps a tag CI deployed until it changes.
ALTER TABLE "StackMember" ADD COLUMN "fileImage" TEXT;
