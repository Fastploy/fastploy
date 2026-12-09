import type * as z from "zod";
import { type Contract, surfacePrefix } from "./contract";
import { mapDateSchemaToStringDate, reviveDates } from "./dates";
import { ApiProblem } from "./problem";

type Part = "params" | "query" | "body";

/** Optional when its schema accepts `undefined` or an empty object. */
type InputPart<C, K extends Part> = C extends { [P in K]: infer S extends z.ZodType }
    ? undefined extends z.input<S>
        ? { [P in K]?: z.input<S> }
        : Record<never, never> extends z.input<S>
          ? { [P in K]?: z.input<S> }
          : { [P in K]: z.input<S> }
    : { [P in K]?: never };

/** Before parsing. */
export type InputOf<C extends Contract> = InputPart<C, "params"> & InputPart<C, "query"> & InputPart<C, "body">;

/** Dates as `Date`. */
export type OutputOf<C extends Contract> = z.output<C["response"]>;

type CallOptions = {
    signal?: AbortSignal;
    /** Then fails with a `TimeoutError`. */
    timeoutMs?: number;
};

/** `O` is what a caller's own client takes per call. */
export type CallArguments<C extends Contract, O = CallOptions> =
    Record<never, never> extends InputOf<C> ? [input?: InputOf<C>, options?: O] : [input: InputOf<C>, options?: O];

export type ApiClient = {
    /** Non-2xx throws an `ApiProblem`; an unreadable answer an `ApiResponseMismatch`. */
    call<C extends Contract>(contract: C, ...args: CallArguments<C>): Promise<OutputOf<C>>;
};

type ApiClientOptions = {
    /** `""` in the browser, which calls its own origin with the session cookie; the configured origin in the CLI. */
    origin: string;
    fetch?: typeof fetch;
    /** Read before every request, so a refreshed key is sent. */
    headers?: () => Promise<HeadersInit> | HeadersInit;
    /**
     * `strict` (the default) refuses an answer its contract does not accept. `lenient` is for clients released apart
     * from the server, such as the CLI: an answer the contract refuses, such as one with a status a newer server
     * added, keeps its values and only gets its dates revived.
     */
    responses?: "strict" | "lenient";
};

/** Not JSON, or a shape the contract refuses. */
export class ApiResponseMismatch extends Error {
    readonly route: string;

    constructor(contract: Contract, problem: string, cause: unknown) {
        const route = `${contract.method} ${contract.path}`;
        super(`${route} answered with ${problem}.`, { cause });
        this.name = ApiResponseMismatch.name;
        this.route = route;
    }
}

/** URL normalisation would turn these into another path, such as `/apps/..` into `/`. */
const UNROUTABLE = new Set(["", ".", ".."]);

type SentInput = { params?: Record<string, unknown>; query?: Record<string, unknown>; body?: unknown };

const revivers = new WeakMap<Contract, z.ZodType>();

/** Built once per contract. */
function reviverOf(contract: Contract) {
    let reviver = revivers.get(contract);
    if (!reviver) {
        reviver = mapDateSchemaToStringDate(contract.response);
        revivers.set(contract, reviver);
    }
    return reviver;
}

function urlOf(origin: string, contract: Contract, { params = {}, query = {} }: SentInput) {
    const path = contract.path.replace(/:(\w+)/g, (_segment, name: string) => {
        const value = String(params[name]);
        if (UNROUTABLE.has(value))
            throw new TypeError(
                `${contract.method} ${contract.path}: the path parameter ${name} cannot be ${JSON.stringify(value)}.`,
            );
        return encodeURIComponent(value);
    });
    return `${origin}${surfacePrefix[contract.surface]}${path}${searchOf(query)}`;
}

function scalar(value: unknown) {
    return value instanceof Date ? value.toISOString() : String(value);
}

/** Arrays repeat their key. */
function searchOf(query: Record<string, unknown>) {
    const search = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) {
        if (value === undefined) continue;
        for (const item of Array.isArray(value) ? value : [value]) search.append(name, scalar(item));
    }
    const text = search.toString();
    return text ? `?${text}` : "";
}

function signalOf({ signal, timeoutMs }: CallOptions) {
    const signals = [signal, timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs)].filter(
        (item) => item !== undefined,
    );
    return signals.length > 1 ? AbortSignal.any(signals) : signals[0];
}

function bodyOf(contract: Contract, text: string): unknown {
    if (!text) return undefined;
    try {
        return JSON.parse(text);
    } catch (error) {
        throw new ApiResponseMismatch(contract, "a body that is not JSON", error);
    }
}

async function outputOf(contract: Contract, response: Response, lenient: boolean) {
    const body = bodyOf(contract, await response.text());
    const parsed = reviverOf(contract).safeParse(body);
    if (parsed.success) return parsed.data;
    if (lenient) return reviveDates(contract.response, body);
    throw new ApiResponseMismatch(contract, "a body its contract does not accept", parsed.error);
}

/** Shared by the dashboard and the CLI. */
export function createApiClient(options: ApiClientOptions): ApiClient {
    const origin = options.origin.replace(/\/+$/, "");
    // Called on its own, never as a method of `options`: browsers refuse `fetch` with another `this`.
    const send = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
    const lenient = options.responses === "lenient";
    return {
        async call<C extends Contract>(
            contract: C,
            ...[input, callOptions = {}]: CallArguments<C>
        ): Promise<OutputOf<C>> {
            const sent: SentInput = input ?? {};
            const headers = new Headers(await options.headers?.());
            headers.set("accept", "application/json, application/problem+json");
            const isPost = contract.method === "POST";
            if (isPost) headers.set("content-type", "application/json");
            const response = await send(urlOf(origin, contract, sent), {
                method: contract.method,
                headers,
                // Every POST carries JSON, so the server can refuse any other content type.
                body: isPost ? JSON.stringify(sent.body ?? {}) : undefined,
                credentials: "same-origin",
                signal: signalOf(callOptions),
            });
            if (!response.ok) throw await ApiProblem.from(response);
            // The reviver is the contract's own response schema with dates mapped, so its output is the contract's;
            // a lenient client's answer may also hold values a newer server added.
            return (await outputOf(contract, response, lenient)) as OutputOf<C>;
        },
    };
}
