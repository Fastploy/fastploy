-- A database with public access answers at a built-in hostname below its Compute's domain, over TLS.
ALTER TABLE "App" ADD COLUMN "publicHostname" TEXT;
CREATE UNIQUE INDEX "App_publicHostname_key" ON "App"("publicHostname");
