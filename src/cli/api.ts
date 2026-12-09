import { ApiResponseMismatch, type CallArguments, createApiClient, type OutputOf } from "@/shared/api/client";
import type { Contract } from "@/shared/api/contract";
import { ApiProblem } from "@/shared/api/problem";
import { CLI_VERSION, type CliContext, callingAgent, token } from "./context";
import { CliError, ExitCode } from "./errors";

type Problem = { title?: string; detail?: string; minimum?: string; error_description?: string };

type CallOptions = {
    /** For a write that is safe to send again, such as an apply with an idempotency key; reads always are. */
    retry?: boolean;
};

export type Api = {
    call<C extends Contract>(contract: C, ...args: CallArguments<C, CallOptions>): Promise<OutputOf<C>>;
};

/** As in `fastploy-cli/0.17.0 (claude-code)`. */
export function headers(context: CliContext, extra: Record<string, string> = {}) {
    const agent = callingAgent(context.env);
    return {
        "fastploy-cli-version": CLI_VERSION,
        "user-agent": `fastploy-cli/${CLI_VERSION}${agent ? ` (${agent})` : ""}`,
        ...extra,
    };
}

/** Network failures become an error that names the address. */
export async function send(context: CliContext, url: string, init: RequestInit, timeoutMs = 60_000) {
    try {
        return await context.fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new CliError(
            `Cannot reach ${context.origin} (${reason}). Check the address and your connection.`,
            "network",
        );
    }
}

async function problemOf(response: Response): Promise<Problem> {
    const text = await response.text();
    try {
        return JSON.parse(text) as Problem;
    } catch {
        return { detail: text.slice(0, 500) || undefined };
    }
}

export function failure(context: CliContext, status: number, problem: Problem): CliError {
    const detail = problem.detail ?? problem.error_description ?? problem.title ?? `Fastploy answered ${status}.`;
    if (status === 426)
        return new CliError(
            `This CLI (${CLI_VERSION}) is too old for ${context.origin}, which needs ${problem.minimum}. Run fastploy update, then retry.`,
            "cli_outdated",
            ExitCode.failure,
            { minimum: problem.minimum },
        );
    if (status === 401)
        return new CliError(
            context.env.FASTPLOY_TOKEN
                ? "FASTPLOY_TOKEN was refused. Create a new key in Settings > Account and security > API keys."
                : "Your login expired or was revoked. Run fastploy login.",
            "unauthorized",
            ExitCode.auth,
        );
    if (status === 403) return new CliError(detail, "forbidden", ExitCode.auth);
    if (status === 404) return new CliError(problem.detail ?? "Not found.", "not_found");
    // Another deployment or Stack operation runs; the same request can succeed once it ends.
    if (status === 409) return new CliError(detail, "busy");
    if (status === 429)
        return new CliError(
            "Fastploy is limiting this key's requests: too many in the last minute. Wait a minute, then retry.",
            "rate_limited",
        );
    if (status >= 500) return new CliError(`Fastploy failed (${status}): ${detail} Try again shortly.`, "server_error");
    return new CliError(detail, "rejected");
}

export async function readResponse<T>(context: CliContext, response: Response): Promise<T> {
    if (!response.ok) throw failure(context, response.status, await problemOf(response));
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
}

const GATEWAY_ERRORS = new Set([502, 503, 504]);

/**
 * A read is safe to repeat, and so is a write the server recognises when it comes again: a dropped connection or
 * gateway error is tried twice more, after one and then two seconds, so a deployment followed for half an hour does not
 * fail on a moment's outage.
 */
async function sendRepeatable(context: CliContext, url: string, init: RequestInit) {
    for (let attempt = 1; ; attempt += 1) {
        const response = await send(context, url, init).catch((error: unknown) => {
            if (attempt < 3 && error instanceof CliError && error.code === "network") return undefined;
            throw error;
        });
        if (response && (attempt >= 3 || !GATEWAY_ERRORS.has(response.status))) return response;
        await context.sleep(1_000 * attempt);
    }
}

const RATE_LIMIT_TRIES = 5;
const LONGEST_WAIT_MS = 60_000;

/** Its `Retry-After` seconds, or 2, 4, 8 and 16 without one; never over a minute. */
function rateLimitWait(response: Response, attempt: number) {
    const seconds = Number(response.headers.get("retry-after"));
    const wait = Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : 1_000 * 2 ** attempt;
    return Math.min(wait, LONGEST_WAIT_MS);
}

/**
 * Fastploy answers 429 before it handles a request, so any request, a write too, is sent again, up to five times:
 * parallel waits in one CI job slow down instead of failing.
 */
function waitingOutRateLimits(sender: typeof send): typeof send {
    return async (context, url, init, timeoutMs) => {
        for (let attempt = 1; ; attempt += 1) {
            const response = await sender(context, url, init, timeoutMs);
            if (response.status !== 429 || attempt >= RATE_LIMIT_TRIES) return response;
            await context.sleep(rateLimitWait(response, attempt));
        }
    };
}

function typedClient(context: CliContext, sender: typeof send) {
    return createApiClient({
        origin: context.origin,
        fetch: (url, init) => sender(context, String(url), init ?? {}),
        headers: async () => headers(context, { authorization: `Bearer ${await token(context)}` }),
        // A released CLI keeps working when a newer server adds a value, such as a status, to an answer.
        responses: "lenient",
    });
}

function cliErrorOf(context: CliContext, error: unknown) {
    if (error instanceof ApiProblem)
        return failure(context, error.status, { ...error.members, title: error.title, detail: error.detail });
    if (error instanceof ApiResponseMismatch)
        return new CliError(
            `${error.message} This CLI (${CLI_VERSION}) may be older than ${context.origin}; run fastploy update, then retry.`,
            "unreadable_answer",
        );
    return error;
}

export function api(context: CliContext): Api {
    const once = typedClient(context, waitingOutRateLimits(send));
    const repeatable = typedClient(context, waitingOutRateLimits(sendRepeatable));
    return {
        async call<C extends Contract>(contract: C, ...[input, options]: CallArguments<C, CallOptions>) {
            const client = (options?.retry ?? contract.method === "GET") ? repeatable : once;
            try {
                // The CLI's options stay here; the input is the same the typed client takes.
                return await client.call(contract, ...([input] as CallArguments<C>));
            } catch (error) {
                throw cliErrorOf(context, error);
            }
        },
    };
}

/** Unauthenticated, for device login. */
export async function postPublic(context: CliContext, path: string, body: unknown) {
    return send(context, `${context.origin}${path}`, {
        method: "POST",
        headers: headers(context, { "content-type": "application/json" }),
        body: JSON.stringify(body),
    });
}
