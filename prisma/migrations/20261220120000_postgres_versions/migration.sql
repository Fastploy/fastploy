-- PostgreSQL versions and extension images (plan RT-44, ADR 0034 decision 43). Each PostgreSQL App records its major
-- and the catalog extensions its container mounts, and so does each of its Deployments.
ALTER TABLE "App" ADD COLUMN "postgresMajor" INTEGER,
ADD COLUMN "postgresExtensions" TEXT[] DEFAULT ARRAY[]::TEXT[];

ALTER TABLE "AppDeployment" ADD COLUMN "postgresMajor" INTEGER,
ADD COLUMN "postgresExtensions" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- Every PostgreSQL database so far ran PostgreSQL 18 from one image with all eight extensions, pg_cron and pgaudit
-- preloaded. They keep all of them, so nothing a database created stops working; their owners turn off the rest.
UPDATE "App"
SET "postgresMajor" = 18,
    "postgresExtensions" = ARRAY['vector', 'postgis', 'pgrouting', 'pg_cron', 'pg_partman', 'hypopg', 'pg_repack', 'pgaudit']
WHERE "appType" = 'POSTGRES';
