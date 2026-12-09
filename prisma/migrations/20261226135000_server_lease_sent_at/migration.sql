-- When the Agent sent the heartbeat that renewed the lease (its own clock): an older heartbeat never replaces it.
ALTER TABLE "server_lease" ADD COLUMN "sentAt" TIMESTAMP(3);
