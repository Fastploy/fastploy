import * as z from "zod";
import type { OperatorChange } from "@/shared/model/operator-change.model";
import type { KeyPrefix } from "./keys";

type Method = "GET" | "POST" | "DELETE";

/**
 * `app` is what the dashboard needs, with no stability promise; `v1` is the public REST API; `raw` holds the streams
 * and downloads that keep URLs of their own, such as `/api/build-logs`, so its paths are whole.
 */
type Surface = "app" | "v1" | "raw";

export const surfacePrefix = { app: "/api/app", v1: "/api/v1", raw: "" } as const satisfies Record<Surface, string>;

/** Such a contract is served by its own URL and called by `EventSource`, `fetch` or a link, never the typed client. */
export const rawResponse = z.instanceof(Response);

/** A resolver loads each one inside the requester's Organization. */
export type ResourceKind =
    | "app"
    | "project"
    | "environment"
    | "stack"
    | "compute"
    | "server"
    | "deployment"
    | "stackDeployment"
    | "plan"
    | "build"
    | "run"
    | "cronJob"
    | "appPort"
    | "appPublicPort"
    | "basicAuth"
    | "domain"
    | "appDomain"
    | "volume"
    | "restorePoint"
    | "returnedVolume"
    | "backupPolicy"
    | "recoveryPoint"
    | "restoreRun"
    | "backupRun"
    | "backupVerification"
    | "notificationWebhook"
    | "gitConnection"
    | "registryConnection"
    | "storageConnection"
    | "restApiKey"
    | "member"
    | "userGroup"
    | "invitation"
    | "alert"
    | "variableRequest";

type Level = "read" | "deploy" | "write" | "create" | "delete";

/** A Project's levels are about the Apps in it; `delete` deletes the Project itself and needs an Organization admin. */
type LevelOf<R extends ResourceKind> = R extends "project" ? "read" | "createApp" | "deleteApp" | "delete" : Level;

type ResourceAccess = {
    [R in ResourceKind]: { kind: "resource"; resource: R; param: string; level: LevelOf<R> };
}[ResourceKind];

/** Every contract declares it; there is no default. */
export type Access =
    /** No session or key. */
    | { kind: "public" }
    /** Any member of the active Organization. */
    /** `withoutOrganization`: also someone with no ACTIVE membership, such as an operator. */
    | { kind: "signedIn"; withoutOrganization?: true }
    | { kind: "organization"; role: "admin" | "owner" }
    /** The resource the path parameter `param` names, loaded in the requester's Organization. */
    | ResourceAccess
    | { kind: "backups" }
    | { kind: "platform"; level: "reader" | "manager" | "owner" }
    /** The handler loads and authorizes what the request names; `reason` says why the pipeline cannot. */
    | { kind: "inHandler"; reason: string };

type AuthMode = "apiKey" | "session";

const DEFAULT_AUTH = { app: ["session"], v1: ["apiKey"], raw: ["session"] } as const satisfies Record<
    Surface,
    readonly AuthMode[]
>;

export function authModes(contract: { surface: Surface; auth?: readonly AuthMode[] }): readonly AuthMode[] {
    return contract.auth ?? DEFAULT_AUTH[contract.surface];
}

/**
 * By client address, by identity, or by address and the path parameter `param` together, such as a Deploy hook's ID.
 */
export type RateLimit = { key: "ip" | "identity" | "ip+param"; param?: string; max: number; windowSeconds: number };

/** A CI job may wait on several at once with one key, every two to five seconds each. */
export const POLLED_RATE_LIMIT: RateLimit = { key: "identity", max: 600, windowSeconds: 60 };

export type ContractInput = {
    surface: Surface;
    /**
     * `stream` and `raw` answer the `Response` their handler built; the pipeline still identifies, limits, parses,
     * resolves and authorizes them, and reads the session from the database.
     */
    kind?: "json" | "stream" | "raw";
    method: Method;
    /** `:name` segments are path parameters, and `params` declares exactly those names. */
    path: string;
    summary: string;
    params?: z.ZodObject;
    /** Query values arrive as strings, so numbers and booleans need `z.coerce` or an enum. */
    query?: z.ZodObject;
    body?: z.ZodType;
    /** The success answer; `z.date()` fields are sent as ISO strings. */
    response: z.ZodType;
    access: Access;
    /** A `v1` route the dashboard calls with its session says `["apiKey", "session"]`. */
    auth?: readonly AuthMode[];
    /**
     * `false` when even a `GET` must read the session and the person's group from the database, such as one that
     * answers a secret. Changes always do.
     */
    cache?: false;
    /**
     * Required on `public` routes, whose buckets PostgreSQL holds so every API instance shares them. Others default to
     * 120 requests a minute per identity.
     */
    rateLimit?: RateLimit;
    /** 1 MiB unless it says more. */
    maxBodyBytes?: number;
    /** Never on a `GET`, which must not change state. */
    destructive?: true;
    /**
     * Key prefixes from `keys`, given what it sent and answered, such as `[keys.prefix(appContracts.get, { appId:
     * input.params?.appId })]`. Never on a `GET`.
     */
    invalidates?: (input: SentInput, output: unknown) => readonly KeyPrefix[];
    /** Every `destructive` change and every Team change declares it. Never on a `GET`. */
    activity?: ActivitySpec;
    /**
     * The service spends it once the change's own checks pass, just before the first write, so a refused change costs
     * no code. Never on a `GET`.
     */
    stepUp?: (input: SentInput) => OperatorChange;
};

type ActivityTarget = {
    /** What the change acted on, such as `app` or `restApiKey`, and its ID. */
    type: string;
    id: string;
    /** Where it sits; the pipeline adds what the contract's resolver found, so a contract names these rarely. */
    projectId?: string;
    environmentId?: string;
    appId?: string;
};

/**
 * Recorded once it succeeded and, for a `destructive` change, also when it failed; `output` is `undefined` after a
 * failure.
 */
export type ActivitySpec = {
    /** What happened, as `<object>.<verb>`, such as `restApiKey.delete`. */
    action: string;
    target: (input: SentInput, output: unknown) => ActivityTarget;
    summary: (input: SentInput, output: unknown) => string;
};

export type SentInput = { params?: Record<string, string>; query?: Record<string, unknown>; body?: unknown };

type PathParamNames<P extends string> = P extends `${string}:${infer Name}/${infer Rest}`
    ? Name | PathParamNames<Rest>
    : P extends `${string}:${infer Name}`
      ? Name
      : never;

type ParamKeys<C> = C extends { params: infer P extends z.ZodObject } ? keyof P["shape"] & string : never;

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

type AccessParamMatch<C extends ContractInput> = C["access"] extends { param: infer P }
    ? P extends PathParamNames<C["path"]>
        ? unknown
        : { "access.param must be a path parameter": P }
    : unknown;

/** A `public` route is called by anyone, so it must say how often. */
type PublicRateLimited<C extends ContractInput> = C["access"] extends { kind: "public" }
    ? C extends { rateLimit: RateLimit }
        ? unknown
        : { "a public contract needs rateLimit": true }
    : unknown;

/** A `stream` or `raw` route answers its handler's `Response`, so its `response` must say so. */
type RawAnswer<C extends ContractInput> = C extends { kind: "stream" | "raw" }
    ? C["response"] extends typeof rawResponse
        ? unknown
        : { "a stream or raw contract answers rawResponse": true }
    : unknown;

/** `unknown` when the path's parameters and `params` name the same keys; otherwise a property that cannot be met. */
type PathParamsMatch<C extends ContractInput> =
    Same<PathParamNames<C["path"]>, ParamKeys<C>> extends true
        ? AccessParamMatch<C> & PublicRateLimited<C> & RawAnswer<C>
        : { "path parameters and params must name the same keys": [PathParamNames<C["path"]>, ParamKeys<C>] };

const contractBrand = Symbol("contract");

/** `bind` and the registries take only these, never a plain object. */
export type Contract<C extends ContractInput = ContractInput> = C & { readonly [contractBrand]: true };

export function isContract(value: object): value is Contract {
    return contractBrand in value;
}

function pathParamNames(path: string) {
    return path
        .split("/")
        .filter((segment) => segment.startsWith(":"))
        .map((segment) => segment.slice(1));
}

/**
 * Literal types are kept so a bound handler and a calling client check against the same types. The path's parameters
 * must be the keys of `params`, at typecheck and, for contracts built without literal types, at load.
 */
export function defineContract<const C extends ContractInput>(contract: C & PathParamsMatch<C>): Contract<C> {
    const names = pathParamNames(contract.path).sort();
    const keys = Object.keys(contract.params?.shape ?? {}).sort();
    const route = `${contract.method} ${contract.path}`;
    if (names.join() !== keys.join()) {
        throw new TypeError(
            `${route}: the path parameters (${names.join(", ")}) differ from params (${keys.join(", ")}).`,
        );
    }
    if (contract.access.kind === "public" && !contract.rateLimit) {
        throw new TypeError(`${route}: a public contract needs rateLimit.`);
    }
    if ((contract.kind === "stream" || contract.kind === "raw") !== (contract.response === rawResponse)) {
        throw new TypeError(`${route}: only a stream or raw contract answers rawResponse, and it always does.`);
    }
    if ("param" in contract.access && !names.includes(contract.access.param)) {
        throw new TypeError(`${route}: access names ${contract.access.param}, which is not a path parameter.`);
    }
    return { ...contract, [contractBrand]: true as const };
}
