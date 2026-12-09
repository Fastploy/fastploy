-- Build methods use product language: Fastploy detects and builds the App automatically.
ALTER TABLE "App" ALTER COLUMN "buildMethod" SET DEFAULT 'AUTOMATIC';
UPDATE "App" SET "buildMethod" = 'AUTOMATIC' WHERE "buildMethod" = 'RAILPACK';
