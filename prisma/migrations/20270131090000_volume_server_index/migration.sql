-- The Volumes of one Server are read on every pass over it.
CREATE INDEX "AppVolume_serverId_idx" ON "AppVolume"("serverId");
