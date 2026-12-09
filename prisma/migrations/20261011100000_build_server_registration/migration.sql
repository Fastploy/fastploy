-- A Worker Server's setup code says whether the Server joins as a Build Server.
ALTER TABLE "ComputeRegistrationToken" ADD COLUMN "serverRole" TEXT NOT NULL DEFAULT 'general';
