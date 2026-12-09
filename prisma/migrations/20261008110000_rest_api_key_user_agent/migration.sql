-- The User-Agent of a REST API key's last request, such as "fastploy-cli/0.18.0 (claude-code)".
ALTER TABLE "RestApiKey" ADD COLUMN "lastUserAgent" TEXT;
