import { handleAgentV1Request } from "@/api/agent/v1";
import { handleGatewayRequest } from "@/api/agent/v1/sessions";
import { handleAppApiRequest } from "@/api/app";
import { handleRawRequest } from "@/api/raw";
import { handleAuthRequest } from "@/api/raw/auth";
import { pollCliLogin, startCliLogin } from "@/api/raw/cli-device";
import { cloudflareCallback } from "@/api/raw/cloudflare-callback";
import { deployHook } from "@/api/raw/deploy-hook";
import { githubCallback } from "@/api/raw/github-callback";
import { githubWebhook } from "@/api/raw/github-webhook";
import { health } from "@/api/raw/health";
import { verifyRouteAccess } from "@/api/raw/route-auth";
import { jwks, openIdConfiguration } from "@/api/raw/well-known";
import { zeeliVaultCallback } from "@/api/raw/zeeli-vault-callback";
import { zeeliVaultInstalled } from "@/api/raw/zeeli-vault-installed";
import { handleApiV1Request } from "@/api/v1/api-index";

export type WebHandler = (request: Request) => Response | Promise<Response>;

interface HostRoute {
    methods: ("GET" | "POST" | "DELETE")[];
    /** Fastify's path syntax: a trailing `*` matches the rest of the path. */
    url: string;
    handler: WebHandler;
}

const route = (methods: HostRoute["methods"], url: string, handler: WebHandler): HostRoute => ({
    methods,
    url,
    handler,
});
const prefix = (methods: HostRoute["methods"], url: string, handler: WebHandler) => [
    route(methods, url, handler),
    route(methods, `${url}/*`, handler),
];

const ALL: HostRoute["methods"] = ["GET", "POST", "DELETE"];

/** A fixed path wins over a prefix that also matches it. */
export const hostRoutes: HostRoute[] = [
    ...prefix(ALL, "/api/app", handleAppApiRequest),
    ...prefix(ALL, "/api/v1", handleApiV1Request),
    route(["GET"], "/api/v1/integrations/github/oauth/callback", githubCallback),
    route(["POST"], "/api/v1/integrations/github/webhook", githubWebhook),
    route(["POST"], "/api/v1/deploy-hook", deployHook),
    ...prefix(["GET", "POST"], "/api/agent/v1", handleAgentV1Request),
    route(["GET"], "/api/agent/install.sh", handleAgentV1Request),
    ...prefix(["POST"], "/internal/agent/v1", handleGatewayRequest),
    route(["GET", "POST"], "/api/auth/*", handleAuthRequest),
    route(["GET"], "/api/health", health),
    route(["GET"], "/api/backup-status", handleRawRequest),
    route(["POST"], "/api/build-logs", handleRawRequest),
    route(["GET"], "/api/deployment-status", handleRawRequest),
    route(["POST"], "/api/replica-logs", handleRawRequest),
    route(["GET"], "/api/volume-data-download", handleRawRequest),
    route(["POST"], "/api/cli/device/code", startCliLogin),
    route(["POST"], "/api/cli/device/token", pollCliLogin),
    route(["GET"], "/api/integrations/cloudflare/callback", cloudflareCallback),
    route(["GET"], "/api/integrations/zeeli-vault/callback", zeeliVaultCallback),
    route(["GET"], "/api/integrations/zeeli-vault/installed", zeeliVaultInstalled),
    route(["GET"], "/api/route-auth/verify", verifyRouteAccess),
    route(["GET"], "/.well-known/openid-configuration", openIdConfiguration),
    route(["GET"], "/.well-known/jwks.json", jwks),
];
