-- A deploy Webhook's ID finds its App with an index, and two Apps can never share one.
CREATE UNIQUE INDEX "App_webhookId_key" ON "App"("webhookId");
