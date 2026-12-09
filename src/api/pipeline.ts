import type { Prisma } from "@prisma/client";
import * as z from "zod";
import dataAccess from "@/server/adapters/db.client";
import { operatorConfirmation } from "@/server/platform/operator-confirmation.utils";
import { requiredPublicOrigin } from "@/server/utils/public-origin.utils";
import type { RequesterIdentity } from "@/server/utils/shared-authorization.utils";
import { type Contract, type SentInput, surfacePrefix } from "@/shared/api/contract";
import { mapDateSchemaToStringDate } from "@/shared/api/dates";
import { queryOf } from "@/shared/api/query";
import type { PlatformSession } from "@/shared/model/platform-session.model";
import { recordActivity } from "./activity";
import { authorize, requireOperator } from "./authorize";
import type { BoundRoute } from "./bind";
import { type Identification, identify as identifyRequester } from "./identity";
import { mapError, problem, validationProblem, withRequestId } from "./problem";
import { identityRateLimit, publicRateLimit } from "./rate-limit";
import { resolve, type Subject } from "./resolvers";
import { bodyLimit, checkBodySize, checkRequestShape, notJson, readBodyText, sendsJson, tooLarge } from "./same-origin";

type Surface = keyof typeof surfacePrefix;

type PipelineConfig = {
    surface: Surface;
    /** Its order is the order routes match in. */
    routes: BoundRoute[];
    identify?: (request: Request, contract: Contract) => Promise<Identification>;
    intercept?: (request: Request, path: string) => Promise<Response | undefined>;
};

type Match = { route: BoundRoute; params: Record<string, string> };

/** API answers are per requester and change with every write: no browser or proxy keeps one. */
const NO_STORE = { "cache-control": "no-store" };

function decodedSegment(segment: string) {
    try {
        return decodeURIComponent(segment);
    } catch (error) {
        if (error instanceof URIError) return undefined;
        throw error;
    }
}

function matchRoute(routes: BoundRoute[], method: string, path: string): Match | undefined {
    const segments = path.split("/").filter(Boolean);
    for (const route of routes) {
        const parts = route.contract.path.split("/").filter(Boolean);
        if (route.contract.method !== method || parts.length !== segments.length) continue;
        const params: Record<string, string> = {};
        const matches = parts.every((part, index) => {
            const segment = segments[index] ?? "";
            if (!part.startsWith(":")) return part === segment;
            const value = decodedSegment(segment);
            if (value === undefined) return false;
            params[part.slice(1)] = value;
            return true;
        });
        if (matches) return { route, params };
    }
    return undefined;
}

function checkShape(request: Request, contract: Contract, identity: RequesterIdentity | null) {
    if (identity?.type === "session") return checkRequestShape(request, contract, requiredPublicOrigin());
    if (contract.body && !sendsJson(request)) return notJson();
    return checkBodySize(request, contract);
}

/**
 * A refused request is never counted, so another site sending refused requests with someone's cookie cannot use up
 * their limit.
 */
function admit(
    request: Request,
    contract: Contract,
    params: Record<string, string>,
    identity: RequesterIdentity | null,
) {
    return (
        checkShape(request, contract, identity) ??
        (identity ? identityRateLimit(request, contract, params, identity) : undefined)
    );
}

/** Counted as it is read, since a `Content-Length` may be missing or wrong. */
async function bodyOf(request: Request, contract: Contract): Promise<{ value?: unknown; tooLarge?: true }> {
    if (!contract.body) return {};
    const text = await readBodyText(request, bodyLimit(contract));
    if (text === null) return { tooLarge: true };
    try {
        return { value: JSON.parse(text) as unknown };
    } catch {
        return {};
    }
}

function parseInput(contract: Contract, params: Record<string, string>, url: URL, body: unknown) {
    return z
        .object({
            params: contract.params ?? z.object({}),
            query: contract.query ?? z.object({}),
            body: contract.body ?? z.undefined(),
        })
        .safeParse({
            params,
            query: queryOf(contract.query, url.searchParams),
            body,
        });
}

function refuseOtherSurfaces(surface: Surface, routes: BoundRoute[]) {
    for (const { contract } of routes) {
        if (contract.surface !== surface) {
            throw new TypeError(
                `${contract.method} ${contract.path} belongs to ${surfacePrefix[contract.surface]}, not ${surfacePrefix[surface]}.`,
            );
        }
    }
}

function operatorTransactionOf(contract: Contract, userId: string | undefined) {
    return <T>(operation: (transaction: Prisma.TransactionClient) => Promise<T>) => {
        const { access } = contract;
        if (access.kind !== "platform" || !userId)
            throw new TypeError(`${contract.method} ${contract.path} is not an operator route.`);
        return dataAccess.client.$transaction(async (transaction) => {
            await requireOperator(transaction, userId, access.level);
            return operation(transaction);
        });
    };
}

/** `Response.redirect` and fetched answers have immutable headers. */
function ownAnswer(result: Response) {
    const headers = new Headers(result.headers);
    if (!headers.has("cache-control")) headers.set("cache-control", NO_STORE["cache-control"]);
    return new Response(result.body, { status: result.status, statusText: result.statusText, headers });
}

function confirmationOf(
    contract: Contract,
    operator: PlatformSession | undefined,
    request: Request,
    input: SentInput,
    setCookie: string[],
) {
    if (!contract.stepUp) return undefined;
    if (!operator)
        throw new TypeError(`${contract.method} ${contract.path} spends a step-up but is not an operator route.`);
    return operatorConfirmation(operator, contract.stepUp(input), {
        headers: request.headers,
        clear: (cookie) => {
            setCookie.push(cookie);
        },
    });
}

function withCookies(response: Response, setCookie: string[]) {
    for (const cookie of setCookie) response.headers.append("set-cookie", cookie);
    return response;
}

export function createPipeline({ surface, routes, identify = identifyRequester, intercept }: PipelineConfig) {
    refuseOtherSurfaces(surface, routes);
    const prefix = surfacePrefix[surface];
    const responseSchemas = new Map(
        routes.map(({ contract }) => [contract, mapDateSchemaToStringDate(contract.response)]),
    );

    function respond(contract: Contract, result: unknown) {
        if (result instanceof Response && (contract.kind === "stream" || contract.kind === "raw"))
            return ownAnswer(result);
        const output = responseSchemas.get(contract)?.safeParse(result);
        if (!output?.success)
            throw new Error(`Invalid response for ${contract.method} ${contract.path}`, { cause: output?.error });
        return output.data === undefined
            ? new Response(null, { headers: NO_STORE })
            : Response.json(output.data, { headers: NO_STORE });
    }

    async function requester(request: Request, contract: Contract): Promise<Identification | "public"> {
        return contract.access.kind === "public" ? "public" : identify(request, contract);
    }

    /** A `destructive` change also records its Activity after it failed, before the failure is answered. */
    async function handled(
        route: BoundRoute,
        context: Parameters<BoundRoute["handle"]>[0],
        subject: Subject,
        requestId: string,
    ) {
        const { contract } = route;
        const activity = { contract, identity: context.identity, input: context as SentInput, subject, requestId };
        try {
            const output = await route.handle(context);
            await recordActivity({ ...activity, output, outcome: "SUCCESS" });
            return output;
        } catch (error) {
            if (contract.destructive) await recordActivity({ ...activity, output: undefined, outcome: "FAILURE" });
            throw error;
        }
    }

    async function run(request: Request, setCookie: string[], requestId: string) {
        const url = new URL(request.url);
        const path = url.pathname.slice(prefix.length);
        const intercepted = await intercept?.(request, path);
        if (intercepted) return intercepted;

        const match = matchRoute(routes, request.method, path);
        if (!match) return problem(404, "Not Found", "The requested API route was not found.");
        const { route, params } = match;
        const { contract } = route;
        const limited = await publicRateLimit(request, contract, params);
        if (limited) return limited;
        const identified = await requester(request, contract);
        if (identified !== "public") setCookie.push(...identified.setCookie);
        if (identified !== "public" && !identified.identity) return problem(401, "Unauthorized");
        const identity = identified === "public" ? null : identified.identity;

        const refused = admit(request, contract, params, identity);
        if (refused) return refused;
        const body = await bodyOf(request, contract);
        if (body.tooLarge) return tooLarge();
        const input = parseInput(contract, params, url, body.value);
        if (!input.success) return validationProblem(input.error);
        const { rows, subject } = identity ? await resolve(identity, contract, params) : { rows: {}, subject: {} };
        await authorize(identity, contract.access, subject);
        const operatorTransaction = operatorTransactionOf(contract, identity?.session.userId);
        const operator = identified === "public" ? undefined : identified.operator;
        const confirmation = await confirmationOf(contract, operator, request, input.data, setCookie);
        const context = {
            identity,
            request,
            resolved: rows,
            operatorTransaction,
            operator,
            confirmation,
            setCookie: (values: string[]) => setCookie.push(...values),
            ...input.data,
        };
        return respond(contract, await handled(route, context, subject, requestId));
    }

    return async (request: Request): Promise<Response> => {
        const setCookie: string[] = [];
        const requestId = crypto.randomUUID();
        try {
            return withCookies(await withRequestId(await run(request, setCookie, requestId), requestId), setCookie);
        } catch (error) {
            return withCookies(await withRequestId(mapError(error, requestId), requestId), setCookie);
        }
    };
}
