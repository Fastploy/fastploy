CREATE TABLE "planned_postgres_extension" (
    "appId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "problem" TEXT,
    "triedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "planned_postgres_extension_pkey" PRIMARY KEY ("appId", "name")
);

ALTER TABLE "planned_postgres_extension" ADD CONSTRAINT "planned_postgres_extension_appId_fkey"
    FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE CASCADE ON UPDATE CASCADE;
