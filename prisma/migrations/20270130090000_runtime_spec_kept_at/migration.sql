-- The daily maintenance deletes a runtime spec nothing names. A spec just kept again for a Deployment that does not
-- name it yet is told apart by when it was last kept.
ALTER TABLE "runtime_spec" RENAME COLUMN "createdAt" TO "keptAt";
