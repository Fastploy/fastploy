-- The kernel a System update restart named that did not boot on the Server, which its restarts then skip.
ALTER TABLE "ComputeNode" ADD COLUMN "unbootableKernel" TEXT;
