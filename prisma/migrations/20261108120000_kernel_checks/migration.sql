-- AlterTable
ALTER TABLE "SystemUpdateStep" ADD COLUMN "kernelBefore" TEXT,
ADD COLUMN "kernelTarget" TEXT,
ADD COLUMN "rollbackReason" TEXT;

-- CreateTable
CREATE TABLE "FailedKernel" (
    "release" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "failedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FailedKernel_pkey" PRIMARY KEY ("release")
);

-- Ubuntu's 7.0.0-41 to -43 generic and 7.0.0-1015-oracle kernels stack an AppArmor label on containers that
-- drops the signals Go sends between its own threads, so gosu hangs in every database image (Launchpad
-- #2172422). 7.0.0-42-generic failed on internal-compute on 2026-11-08.
INSERT INTO "FailedKernel" ("release", "reason") VALUES
    ('7.0.0-41-generic', 'Databases cannot start on it: an AppArmor change makes their privilege drop (gosu) hang (Ubuntu bug 2172422).'),
    ('7.0.0-42-generic', 'Databases cannot start on it: an AppArmor change makes their privilege drop (gosu) hang (Ubuntu bug 2172422).'),
    ('7.0.0-43-generic', 'Databases cannot start on it: an AppArmor change makes their privilege drop (gosu) hang (Ubuntu bug 2172422).'),
    ('7.0.0-1015-oracle', 'Databases cannot start on it: an AppArmor change makes their privilege drop (gosu) hang (Ubuntu bug 2172531).');
