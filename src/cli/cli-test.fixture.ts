import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { vi } from "vitest";
import { createTestApp } from "@/__tests__/app-test.utils";
import { type Contract, surfacePrefix } from "@/shared/api/contract";
import { mapDateSchemaToStringDate } from "@/shared/api/dates";
import { v1Contracts } from "@/shared/contracts/v1";
import { RELEASE_PUBLIC_KEYS } from "../../integrations/deploy-action/release-signature.mjs";
import type { Command } from "./command";
import type { CliContext, Keychain } from "./context";
import { parse } from "./main";

export const ORIGIN = "https://fastploy.test";

/** Stands in for Fastploy's release key: the CLI under test trusts it. */
const testReleaseKey = generateKeyPairSync("ed25519");
RELEASE_PUBLIC_KEYS.push(
    Buffer.from(testReleaseKey.publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64"),
);

/** Signed with the trusted test key unless `key`. */
export function signedReleaseRoutes(release: unknown, key = testReleaseKey.privateKey) {
    const bytes = Buffer.from(JSON.stringify(release));
    return {
        "GET /cli/latest.json": () => new Response(bytes),
        "GET /cli/latest.json.sig": () => new Response(`${sign(null, bytes, key).toString("base64")}\n`),
    };
}

type Call = {
    method: string;
    path: string;
    body: unknown;
    headers: Headers;
    contract?: string;
};
type Handler = unknown | ((call: Call) => unknown);

const v1Entries: [string, Contract][] = Object.entries(v1Contracts);

/** As the REST API's router would match it. */
function v1ContractOf(method: string, pathname: string) {
    if (!pathname.startsWith(`${surfacePrefix.v1}/`)) return undefined;
    const segments = pathname.slice(surfacePrefix.v1.length).split("/").filter(Boolean);
    const match = v1Entries.find(([, contract]) => {
        const parts = contract.path.split("/").filter(Boolean);
        return (
            contract.method === method &&
            parts.length === segments.length &&
            parts.every((part, index) => part.startsWith(":") || part === segments[index])
        );
    });
    if (!match) throw new Error(`${method} ${pathname} matches no contract in v1Contracts.`);
    return match;
}

/**
 * Parsed through its contract's response, so a fixture the API could never answer fails the test. Error answers pass as
 * they are.
 */
async function answerOf(name: string, contract: Contract, result: unknown) {
    if (result instanceof Response && !result.ok) return result;
    const text = result instanceof Response ? await result.text() : undefined;
    const value = result instanceof Response ? (text ? JSON.parse(text) : undefined) : result;
    const parsed = mapDateSchemaToStringDate(contract.response).safeParse(value);
    if (!parsed.success)
        throw new Error(`The fixture for ${name} does not match its contract's response: ${parsed.error.message}`);
    return parsed.data === undefined ? new Response(null) : Response.json(parsed.data);
}

/**
 * Handlers by "METHOD /path?query" (or without the query). Unknown routes answer 404 like the API. A call under /api/v1
 * must match a contract in `v1Contracts`, and its fixture is parsed through that contract's response.
 */
export function fakeApi(routes: Record<string, Handler>) {
    const calls: Call[] = [];
    const fetch = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = new URL(String(input));
        const method = init.method ?? "GET";
        const [name, contract] = v1ContractOf(method, url.pathname) ?? [];
        const call: Call = {
            method,
            path: `${url.pathname}${url.search}`,
            body: init.body ? JSON.parse(String(init.body)) : undefined,
            headers: new Headers(init.headers),
            ...(name ? { contract: name } : {}),
        };
        calls.push(call);
        const handler = routes[`${method} ${call.path}`] ?? routes[`${method} ${url.pathname}`];
        if (handler === undefined)
            return Response.json({ title: "Not Found", detail: `No route ${method} ${call.path}` }, { status: 404 });
        const result = typeof handler === "function" ? await handler(call) : handler;
        if (name && contract) return answerOf(name, contract, result);
        return result instanceof Response ? result : Response.json(result);
    });
    return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
}

export function memoryKeychain(keys: Record<string, string> = {}): Keychain & { keys: Record<string, string> } {
    return {
        keys,
        get: async (origin) => keys[origin],
        set: async (origin, value) => {
            keys[origin] = value;
        },
        delete: async (origin) => {
            delete keys[origin];
        },
    };
}

type TestContext = CliContext & { logs: string[]; printed: string[] };

/** The clock moves only when the command sleeps; there is no terminal. */
export function testContext(overrides: Partial<CliContext> = {}): TestContext {
    const logs: string[] = [];
    const printed: string[] = [];
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), "fastploy-home-")));
    let time = Date.parse("2026-09-26T08:00:00Z");
    return {
        cwd: home,
        env: {},
        json: false,
        interactive: false,
        yes: false,
        origin: ORIGIN,
        configDir: path.join(home, ".config", "fastploy"),
        home,
        platform: "linux",
        execPath: path.join(home, "node", "bin", "node"),
        cliDir: path.join(home, ".fastploy", "lib", "node_modules", "fastploy"),
        keychain: memoryKeychain({ [ORIGIN]: "fp_test_key" }),
        fetch: fakeApi({}).fetch,
        log: (message) => logs.push(message),
        print: (message) => printed.push(message),
        sleep: async (ms) => {
            time += ms;
        },
        now: () => time,
        readStdin: async () => "",
        prompt: async () => "",
        openUrl: async () => true,
        exec: () => 0,
        ...overrides,
        logs,
        printed,
    };
}

// Beside a full gate's other projects a test that spawns git a few times took over Vitest's 5 seconds.
vi.setConfig({ testTimeout: 20_000 });

const gitIn =
    (root: string) =>
    (...args: string[]) =>
        execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

let template: { root: string; head: string } | undefined;

/** Made with git once: running git init, add and commit per test took seconds on a busy CI runner. */
function repositoryTemplate() {
    if (template) return template;
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "fastploy-template-")));
    const git = gitIn(root);
    git("init", "-q", "-b", "main");
    git("remote", "add", "origin", "git@github.com:acme/shop.git");
    writeFileSync(path.join(root, "fastploy.yaml"), "version: 1\nservices:\n  web: { port: 3000 }\n");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "init");
    template = { root, head: git("rev-parse", "HEAD") };
    return template;
}

type Link = { projectId: string; environmentId: string };

function writeLink(root: string, link: Link) {
    mkdirSync(path.join(root, ".fastploy"));
    writeFileSync(path.join(root, ".fastploy", "link.json"), JSON.stringify(link));
}

/** Outside any Git repository. */
export function tempFolder(link?: Link) {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "fastploy-folder-")));
    if (link) writeLink(root, link);
    return root;
}

export function tempRepository(link?: Link) {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "fastploy-repo-")));
    cpSync(repositoryTemplate().root, root, { recursive: true });
    const git = gitIn(root);
    if (link) writeLink(root, link);
    return { root, head: repositoryTemplate().head, git };
}

export function run(command: Command, context: CliContext, ...args: string[]) {
    const input = parse(command, args);
    const yes = context.yes || input.values.yes === true;
    return command.run({ ...context, yes, json: context.json || input.values.json === true }, input);
}

/** Dates as the ISO strings the API sent. */
export const asJson = (data: unknown): unknown => JSON.parse(JSON.stringify(data));

export const LINK = { projectId: "project", environmentId: "environment" };

const CREATED_AT = "2026-09-26T07:00:00.000Z";

export function project(patch: object = {}) {
    return {
        id: "project",
        name: "Shop",
        organizationId: "org",
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
        ...patch,
    };
}

export function environment(patch: object = {}) {
    return {
        id: "environment",
        organizationId: "org",
        projectId: "project",
        computeId: "compute",
        name: "Production",
        slug: "production",
        type: "PRODUCTION",
        protected: false,
        deployedAt: null,
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
        ...patch,
    };
}

export function compute(patch: object = {}) {
    return { id: "compute", name: "Main", status: "READY", ...patch };
}

export function stackService(patch: object = {}) {
    return {
        name: "web",
        appId: "app-web",
        appType: "APP",
        urls: ["https://shop.example.com"],
        addresses: [{ url: "https://shop.example.com", status: "ACTIVE", message: null, pending: false }],
        alerts: [],
        ...patch,
    };
}

export function stackSummary(patch: object = {}) {
    return {
        id: "stack",
        projectId: "project",
        environmentId: "environment",
        environment: { name: "Production", slug: "production", type: "PRODUCTION" },
        repository: { owner: "acme", name: "shop", branch: "main", path: "fastploy.yaml" },
        autoDeploy: false,
        queuedCommitSha: null,
        previews: false,
        services: [stackService()],
        latestDeployment: null,
        ...patch,
    };
}

/** A Project made in the dashboard, with Apps `web` and `db` in an Environment that follows no file. */
export const DASHBOARD_PROJECT = {
    "GET /api/v1/projects": [project()],
    "GET /api/v1/environments?projectId=project": [environment()],
    "GET /api/v1/apps?projectId=project": [
        createTestApp({ id: "app-web", name: "web", projectId: "project", environmentId: "environment" }),
        createTestApp({
            id: "app-db",
            name: "db",
            appType: "POSTGRES",
            projectId: "project",
            environmentId: "environment",
        }),
    ],
};

/** The two ways to name an Environment without a repository: the folder's link, or flags alone. */
export const WITHOUT_REPOSITORY = [
    { how: "a linked folder", link: LINK, flags: [] },
    { how: "flags", link: undefined, flags: ["--project", "Shop", "--environment", "production"] },
];

export function deployedService(patch: object = {}) {
    return {
        name: "web",
        appId: "app-web",
        deploymentId: "d-web",
        status: "DEPLOYED",
        errorMessage: null,
        failedStage: null,
        image: null,
        urls: ["https://shop.example.com"],
        addresses: [{ url: "https://shop.example.com", status: "ACTIVE", message: null, pending: false }],
        ...patch,
    };
}

export function appDeployment(patch: object = {}) {
    return { deploymentId: "d-web", appId: "app-web", status: "DEPLOYED", createdAt: CREATED_AT, ...patch };
}
