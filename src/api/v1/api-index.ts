import type * as z from "zod";
import type { BoundRoute } from "@/api/bind";
import { createPipeline } from "@/api/pipeline";
import paramService, { ParamService } from "@/server/platform/param.service";
import { getIdentityFromApiKeyHeader } from "@/server/utils/requester-identity.utils";
import { type Contract, surfacePrefix } from "@/shared/api/contract";
import { toJsonSchema } from "@/shared/api/dates";
import { problemResponseSchema } from "@/shared/api/problem";
import { v1Contracts } from "@/shared/contracts/v1";
import { problem } from "../problem";
import { accountRoutes } from "./account/account.routes";
import { appRoutes } from "./app/app.routes";
import { backupRoutes } from "./app/backups/backups.routes";
import { appChangeRoutes } from "./app/changes/changes.routes";
import { deployRoutes } from "./app/deploy/deploy.routes";
import { jobRoutes } from "./app/jobs/jobs.routes";
import { runRoutes } from "./app/runs/runs.routes";
import { tunnelRoutes } from "./app/tunnel/tunnel.routes";
import { appVariableRoutes } from "./app/variables/variables.routes";
import { computeRoutes } from "./compute/compute.routes";
import { environmentRoutes } from "./environment/environment.routes";
import { projectRoutes } from "./project/project.routes";
import { stackRoutes } from "./stack/stack.routes";
import { storageRoutes } from "./storage-connection/storage-connection.routes";
import { variableRequestRoutes } from "./variable-request/variable-request.routes";

const prefix = surfacePrefix.v1;
/** The oldest Fastploy CLI this API still serves; older ones are told to update. */
export const MINIMUM_CLI_VERSION = "0.5.0";
export const v1Routes: BoundRoute[] = [
    ...accountRoutes,
    ...computeRoutes,
    ...projectRoutes,
    ...environmentRoutes,
    ...appRoutes,
    ...appVariableRoutes,
    ...appChangeRoutes,
    ...variableRequestRoutes,
    ...stackRoutes,
    ...storageRoutes,
    ...deployRoutes,
    ...runRoutes,
    ...jobRoutes,
    ...backupRoutes,
    ...tunnelRoutes,
];
async function intercept(request: Request, path: string) {
    if (request.method === "GET" && (path === "/openapi" || path === "/openapi.json")) {
        return serveDocs(path, request.headers.get("authorization"));
    }
    return outdatedCli(request.headers.get("fastploy-cli-version"));
}

export const handleApiV1Request = createPipeline({
    surface: "v1",
    routes: v1Routes,
    intercept,
});

async function serveDocs(path: string, authorization: string | null) {
    const isPublic = await paramService.getBoolean(ParamService.API_OPEN_API_SPEC_ENABLED);
    if (!isPublic && !(await getIdentityFromApiKeyHeader(authorization))) return unauthorized();
    return path === "/openapi.json"
        ? Response.json(openApiDocument())
        : new Response(scalarPage, { headers: { "content-type": "text/html; charset=utf-8" } });
}

/** Development builds have no plain version. */
function outdatedCli(version: string | null) {
    if (!version || !/^\d+\.\d+\.\d+$/.test(version)) return undefined;
    const current = version.split(".").map(Number);
    const minimum = MINIMUM_CLI_VERSION.split(".").map(Number);
    const differs = current.findIndex((part, index) => part !== minimum[index]);
    if (differs === -1 || (current[differs] ?? 0) > (minimum[differs] ?? 0)) return undefined;
    return Response.json(
        {
            type: "about:blank",
            title: "Upgrade Required",
            status: 426,
            detail: "This Fastploy CLI is too old. Run fastploy update, then retry.",
            code: "cli_outdated",
            minimum: MINIMUM_CLI_VERSION,
        },
        { status: 426, headers: { "content-type": "application/problem+json", "cache-control": "no-store" } },
    );
}

function unauthorized() {
    return problem(401, "Unauthorized");
}

/**
 * One released version, which the browser runs only while its bytes match: this page shares the dashboard's origin. A new
 * version's hash is `openssl dgst -sha384 -binary dist/browser/standalone.js | base64` of its npm package.
 */
const SCALAR = {
    url: "https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.88.0/dist/browser/standalone.js",
    integrity: "sha384-EqxZbpc6fWzLoOtNJjm24j61zNQ6Rx5036TDFn84mI+ScgpUOYBghjuYMGddOviy",
};

const scalarPage = `<!doctype html>
<html>
<head><title>Fastploy REST API</title><meta charset="utf-8" /></head>
<body>
<script id="api-reference" data-url="${prefix}/openapi.json"></script>
<script src="${SCALAR.url}" integrity="${SCALAR.integrity}" crossorigin="anonymous"></script>
</body>
</html>`;

function parameters(schema: z.ZodType | undefined, location: "path" | "query") {
    if (!schema) return [];
    const json = toJsonSchema(schema, "input") as { properties?: object; required?: string[] };
    const required = new Set(json.required);
    return Object.entries(json.properties ?? {}).map(([name, property]) => ({
        name,
        in: location,
        required: location === "path" || required.has(name),
        schema: property,
    }));
}

const PROBLEMS = {
    400: "Bad Request",
    401: "Unauthorized",
    403: "Forbidden",
    404: "Not Found",
    409: "Conflict",
    413: "Payload Too Large",
    415: "Unsupported Media Type",
    422: "Unprocessable Entity",
    426: "Upgrade Required",
    429: "Too Many Requests",
    500: "Internal Server Error",
    503: "Service Unavailable",
};

function openApiDocument() {
    const problem = (status: keyof typeof PROBLEMS) => ({ [status]: { $ref: `#/components/responses/${status}` } });
    const paths: Record<string, Record<string, unknown>> = {};
    const contracts: Contract[] = Object.values(v1Contracts);
    for (const route of contracts) {
        const openApiPath = prefix + route.path.replace(/:(\w+)/g, "{$1}");
        paths[openApiPath] = {
            ...paths[openApiPath],
            [route.method.toLowerCase()]: {
                summary: route.summary,
                security: [{ bearerAuth: [] }],
                parameters: [...parameters(route.params, "path"), ...parameters(route.query, "query")],
                ...(route.body && {
                    requestBody: {
                        required: true,
                        content: { "application/json": { schema: toJsonSchema(route.body, "input") } },
                    },
                }),
                responses: {
                    200: {
                        description: "OK",
                        content: { "application/json": { schema: toJsonSchema(route.response) } },
                    },
                    ...problem(400),
                    ...problem(401),
                    ...problem(403),
                    ...problem(404),
                    ...problem(409),
                    ...(route.body && { ...problem(413), ...problem(415) }),
                    ...problem(422),
                    ...problem(426),
                    ...problem(429),
                    ...problem(500),
                    ...problem(503),
                },
            },
        };
    }
    return {
        openapi: "3.1.0",
        info: { title: "Fastploy REST API", version: "1.0.0" },
        components: {
            securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } },
            schemas: { Problem: toJsonSchema(problemResponseSchema) },
            responses: Object.fromEntries(
                Object.entries(PROBLEMS).map(([status, description]) => [
                    status,
                    {
                        description,
                        content: { "application/problem+json": { schema: { $ref: "#/components/schemas/Problem" } } },
                    },
                ]),
            ),
        },
        paths,
    };
}
