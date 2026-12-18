import { ServiceException } from "@/shared/model/service.exception.model";
import { EnvVarUtils } from "../utils/env-var.utils";
import serviceVariablesService from "./service-variables.service";

const { findMany } = vi.hoisted(() => ({ findMany: vi.fn() }));
vi.mock("@/server/adapters/db.client", () => ({ default: { client: { app: { findMany } } } }));

/** `${{service.NAME}}`, spelled out so it isn't mistaken for a template placeholder. */
const ref = (inner: string) => ["$", "{{", inner, "}}"].join("");

type Service = {
    id?: string;
    appType?: string;
    variables?: Record<string, string>;
    ports?: number[];
    domains?: { hostname: string; pathPrefix: string }[];
    alias?: string;
    startCommand?: string | null;
    connectionPooling?: boolean;
};

const defaults = {
    appType: "APP",
    variables: {},
    ports: [] as number[],
    domains: [],
    startCommand: null,
    connectionPooling: false,
};

function environment(services: Record<string, Service>) {
    findMany.mockImplementation(async ({ where }: { where: { environmentId: string } }) => {
        if (where.environmentId !== "env-1") return [];
        return Object.entries(services).map(([name, overrides]) => {
            const service = { ...defaults, id: `app-${name}`, ...overrides };
            return {
                id: service.id,
                name,
                appType: service.appType,
                connectionPooling: service.connectionPooling,
                startCommand: service.startCommand,
                encryptedVariables: EnvVarUtils.encrypt(service.variables),
                appPorts: service.ports.map((port) => ({ port, protocol: "TCP" })),
                domains: service.domains,
                stackMemberships: service.alias ? [{ serviceName: service.alias }] : [],
            };
        });
    });
}

const offered = (variables: Record<string, string>, shared: Record<string, string> = {}) =>
    serviceVariablesService.forReferences(serviceVariablesService.directory("env-1"), variables, shared);

describe("serviceVariablesService.forReferences", () => {
    beforeEach(() => {
        findMany.mockReset();
    });

    it("offers a service's variables with their own references resolved", async () => {
        environment({
            api: { variables: { BASE: `https://${ref("environment.DOMAIN")}/${ref("auth.PATH")}` } },
            auth: { variables: { PATH: "login" } },
        });

        await expect(offered({ API: ref("api.BASE") }, { DOMAIN: "shop.test" })).resolves.toEqual({
            api: { BASE: "https://shop.test/login" },
        });
    });

    it("offers HOST, PORT and URL, preferring the stable alias and a variable of the same name", async () => {
        environment({
            web: { alias: "web", ports: [3000, 9090], domains: [{ hostname: "shop.test", pathPrefix: "/" }] },
            api: {
                id: "app-api-1",
                ports: [8080],
                domains: [{ hostname: "shop.test", pathPrefix: "/api" }],
                variables: { PORT: "8081" },
            },
            worker: {},
        });

        await expect(
            offered({
                A: `${ref("web.HOST")}:${ref("web.PORT")} ${ref("web.URL")}`,
                B: `${ref("api.HOST")}:${ref("api.PORT")} ${ref("api.URL")}`,
                C: `${ref("worker.HOST")} ${ref("worker.PORT")} ${ref("worker.URL")}`,
            }),
        ).resolves.toEqual({
            web: { HOST: "web", PORT: "3000", URL: "https://shop.test" },
            api: { HOST: "svc-app-api-1", PORT: "8081", URL: "https://shop.test/api" },
            worker: { HOST: "svc-app-worker" },
        });
    });

    it("finds an App named in the dashboard by its lowercase name, and prefers an exact name", async () => {
        environment({
            "Docmost PostgreSQL": {
                id: "app-docs-db",
                appType: "POSTGRES",
                ports: [5432],
                variables: { POSTGRES_DB: "docs", POSTGRES_USER: "docs", POSTGRES_PASSWORD: "pw" },
            },
            Web: { ports: [3000], domains: [{ hostname: "docs.shop.test", pathPrefix: "/" }] },
            web: { ports: [8080] },
        });

        await expect(
            offered({
                DATABASE_URL: ref("docmost-postgresql.DATABASE_URL"),
                PORT: ref("web.PORT"),
                UNKNOWN: ref("docmost.URL"),
            }),
        ).resolves.toEqual({
            "docmost-postgresql": { DATABASE_URL: "postgresql://docs:pw@svc-app-docs-db:5432/docs" },
            web: { PORT: "8080" },
        });
    });

    it("offers the public host of an App's first Hostname", async () => {
        environment({ web: { ports: [3000], domains: [{ hostname: "shop.test", pathPrefix: "/app" }] } });

        await expect(offered({ HOST: ref("web.PUBLIC_HOST") })).resolves.toEqual({
            web: { PUBLIC_HOST: "shop.test" },
        });
    });

    it("offers a database's connection settings through its alias", async () => {
        environment({
            db: {
                appType: "POSTGRES",
                alias: "db",
                ports: [5432],
                variables: { POSTGRES_DB: "shop", POSTGRES_USER: "app", POSTGRES_PASSWORD: "p@ss/word" },
            },
        });

        await expect(
            offered({
                URL: ref("db.DATABASE_URL"),
                PARTS: `${ref("db.USER")} ${ref("db.PASSWORD")} ${ref("db.DATABASE")} ${ref("db.PORT")}`,
            }),
        ).resolves.toEqual({
            db: {
                DATABASE_URL: "postgresql://app:p%40ss%2Fword@db:5432/shop",
                USER: "app",
                PASSWORD: "p@ss/word",
                DATABASE: "shop",
                PORT: "5432",
            },
        });
    });

    it("offers a pooled URL only when the PostgreSQL database pools its connections", async () => {
        const db = { appType: "POSTGRES", alias: "db", ports: [5432], variables: { POSTGRES_PASSWORD: "p" } };
        environment({ db: { ...db, id: "app-db", connectionPooling: true } });
        await expect(offered({ URL: ref("db.POOLED_URL") })).resolves.toEqual({
            db: { POOLED_URL: "postgresql://postgres:p@svc-pgb-app-db:6543/postgres" },
        });
        environment({ db });
        await expect(offered({ URL: ref("db.POOLED_URL") })).resolves.toEqual({});
    });

    it("offers a Redis URL with its password encoded", async () => {
        environment({
            cache: {
                appType: "REDIS",
                alias: "cache",
                ports: [6379],
                variables: { REDIS_PASSWORD: "a%b/c" },
                startCommand: "--requirepass $(REDIS_PASSWORD) --appendonly yes",
            },
        });

        await expect(offered({ REDIS_URL: ref("cache.URL"), P: ref("cache.PASSWORD") })).resolves.toEqual({
            cache: { URL: "redis://default:a%25b%2Fc@cache:6379", PASSWORD: "a%b/c" },
        });
    });

    it("leaves out missing services and names, and reads the Environment once", async () => {
        environment({ web: { variables: { A: "1" } } });

        await expect(offered({ X: ref("web.MISSING"), Y: ref("ghost.URL"), Z: ref("web.A") })).resolves.toEqual({
            web: { A: "1" },
        });
        expect(findMany).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ where: { environmentId: "env-1" } }),
        );
    });

    it("reads nothing when no variable references a service", async () => {
        environment({ web: {} });
        await expect(offered({ A: "1", B: ref("environment.DOMAIN") })).resolves.toEqual({});
        expect(findMany).not.toHaveBeenCalled();
    });

    it("shares one read between the references and endpoints of several Apps", async () => {
        environment({ db: { appType: "POSTGRES", alias: "db", ports: [5432], variables: { POSTGRES_PASSWORD: "p" } } });
        const directory = serviceVariablesService.directory("env-1");

        await serviceVariablesService.forReferences(directory, { URL: ref("db.DATABASE_URL") }, {});
        await serviceVariablesService.endpoints(directory, { URL: ref("db.DATABASE_URL") });
        await serviceVariablesService.forReferences(directory, { HOST: ref("db.HOST") }, {});

        expect(findMany).toHaveBeenCalledOnce();
    });

    it("lets two services point at each other when no value depends on itself", async () => {
        environment({
            web: { alias: "web", ports: [3000], variables: { WORKER: ref("worker.HOST") } },
            worker: { alias: "worker", ports: [4000], variables: { WEB: ref("web.HOST") } },
        });

        await expect(offered({ A: ref("web.WORKER"), B: ref("worker.WEB") })).resolves.toEqual({
            web: { WORKER: "worker" },
            worker: { WEB: "web" },
        });
    });

    it("rejects values that depend on themselves", async () => {
        environment({
            web: { variables: { A: ref("worker.B") } },
            worker: { variables: { B: ref("web.A") } },
        });

        await expect(offered({ X: ref("web.A") })).rejects.toThrow(
            new ServiceException("These references depend on each other: web.A → worker.B → web.A."),
        );
    });
});

describe("serviceVariablesService.endpoints", () => {
    beforeEach(() => {
        findMany.mockReset();
    });

    it("lists each referenced service that listens on a port once, by its alias", async () => {
        environment({
            db: { appType: "POSTGRES", alias: "db", ports: [5432], variables: { POSTGRES_PASSWORD: "p" } },
            cache: { appType: "REDIS", alias: "cache", ports: [6379] },
            api: { id: "app-api-1", ports: [8080] },
            worker: { alias: "worker" },
        });
        await expect(
            serviceVariablesService.endpoints(serviceVariablesService.directory("env-1"), {
                DATABASE_URL: ref("db.DATABASE_URL"),
                DB_HOST: ref("db.HOST"),
                REDIS_URL: ref("cache.URL"),
                API: `http://${ref("api.HOST")}`,
                WORKER: ref("worker.HOST"),
                MISSING: ref("gone.URL"),
                SHARED: ref("environment.DOMAIN"),
            }),
        ).resolves.toEqual(["db:5432", "cache:6379", "svc-app-api-1:8080"]);
    });

    it("waits for the pooler when a service connects through it", async () => {
        environment({
            db: { id: "app-db", appType: "POSTGRES", alias: "db", ports: [5432], connectionPooling: true },
        });
        await expect(
            serviceVariablesService.endpoints(serviceVariablesService.directory("env-1"), {
                DATABASE_URL: ref("db.POOLED_URL"),
            }),
        ).resolves.toEqual(["svc-pgb-app-db:6543"]);
    });
});

describe("serviceVariablesService.databases", () => {
    beforeEach(() => {
        findMany.mockReset();
    });

    it("lists each referenced database Fastploy backs up once, and no Redis or App", async () => {
        environment({
            db: { id: "app-db", appType: "POSTGRES", ports: [5432] },
            analytics: { id: "app-analytics", appType: "CLICKHOUSE", ports: [8123] },
            cache: { appType: "REDIS", ports: [6379] },
            api: { ports: [8080] },
        });
        await expect(
            serviceVariablesService.databases(serviceVariablesService.directory("env-1"), {
                DATABASE_URL: ref("db.DATABASE_URL"),
                DB_PASSWORD: ref("db.PASSWORD"),
                CLICKHOUSE_URL: ref("analytics.DATABASE_URL"),
                REDIS_URL: ref("cache.URL"),
                API: ref("api.URL"),
                MISSING: ref("gone.URL"),
            }),
        ).resolves.toEqual([
            { id: "app-db", name: "db" },
            { id: "app-analytics", name: "analytics" },
        ]);
    });
});

describe("serviceVariablesService.referenceNames", () => {
    beforeEach(() => {
        findMany.mockReset();
    });

    it("names each other App's variables and what it offers besides them, never a value", async () => {
        environment({
            web: {
                variables: { API_KEY: "secret" },
                ports: [3000],
                domains: [{ hostname: "a.test", pathPrefix: "/" }],
            },
            "Main DB": { appType: "POSTGRES", variables: { POSTGRES_PASSWORD: "pw" }, connectionPooling: true },
            cache: { appType: "REDIS" },
        });

        const names = await serviceVariablesService.referenceNames("env-1", "app-self");

        expect(findMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: { environmentId: "env-1", id: { not: "app-self" } } }),
        );
        expect(names).toEqual([
            {
                appId: "app-web",
                service: "web",
                appName: "web",
                names: ["API_KEY", "HOST", "PORT", "URL", "PUBLIC_HOST"],
            },
            {
                appId: "app-Main DB",
                service: "main-db",
                appName: "Main DB",
                names: [
                    "POSTGRES_PASSWORD",
                    "HOST",
                    "PORT",
                    "USER",
                    "PASSWORD",
                    "DATABASE",
                    "DATABASE_URL",
                    "POOLED_URL",
                ],
            },
            { appId: "app-cache", service: "cache", appName: "cache", names: ["HOST", "PORT", "PASSWORD", "URL"] },
        ]);
        expect(JSON.stringify(names)).not.toContain("secret");
    });
});
