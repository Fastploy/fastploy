-- A Deployment that reused, or rolled back to, a build of its own App runs the image that build pushed.
UPDATE "AppDeployment" reused
SET "buildDigest" = built."buildDigest"
FROM "AppDeployment" built
WHERE reused."buildDigest" IS NULL
  AND reused."buildJobName" = built."buildJobName"
  AND reused."appId" = built."appId"
  AND built."buildState" = 'SUCCEEDED'
  AND built."buildDigest" IS NOT NULL;
