-- PgBouncer in front of a PostgreSQL App.
ALTER TABLE "App" ADD COLUMN "connectionPooling" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "App" ADD COLUMN "connectionPoolMode" TEXT NOT NULL DEFAULT 'TRANSACTION';
ALTER TABLE "App" ADD COLUMN "connectionPoolSize" INTEGER NOT NULL DEFAULT 20;
