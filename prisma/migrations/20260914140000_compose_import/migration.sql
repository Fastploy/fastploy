ALTER TABLE "Stack" ADD COLUMN "configurationMode" TEXT NOT NULL DEFAULT 'COMPOSE';
ALTER TABLE "Stack" ADD CONSTRAINT "Stack_configurationMode_check" CHECK ("configurationMode" IN ('COMPOSE', 'IMPORTED'));
