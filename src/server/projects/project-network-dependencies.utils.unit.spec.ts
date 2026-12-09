import { getAppConnections, getProjectNetworkDependencies } from "./project-network-dependencies.utils";

const ref = (inner: string) => ["$", "{{", inner, "}}"].join("");

describe("getProjectNetworkDependencies", () => {
    it("finds referenced app hosts in any value, excluding self-references", () => {
        expect(
            getProjectNetworkDependencies(
                new Map<string, Record<string, string>>([
                    ["web", { SELF: "svc-web", DB: "svc-db:5432", CACHE: "svc-cache:6379" }],
                    ["db", { UNRELATED: "value" }],
                    ["cache", {}],
                    ["worker", { CONFIG: "line one\nhost=svc-db" }],
                ]),
                [],
            ),
        ).toEqual([
            { source: "web", target: "db" },
            { source: "web", target: "cache" },
            { source: "worker", target: "db" },
        ]);
    });

    it("follows references to other services by name, once per pair", () => {
        const apps = [
            { id: "app-web", name: "web" },
            { id: "app-api", name: "api" },
            { id: "app-db", name: "db" },
        ];
        expect(
            getProjectNetworkDependencies(
                new Map<string, Record<string, string>>([
                    ["app-web", { API_URL: `http://${ref("api.HOST")}:${ref("api.PORT")}`, SELF: ref("web.URL") }],
                    ["app-api", { DATABASE_URL: ref("db.POOLED_URL"), DIRECT_URL: ref("db.DATABASE_URL") }],
                    ["app-db", { SHARED: ref("environment.DOMAIN"), GONE: ref("missing.URL") }],
                ]),
                apps,
            ),
        ).toEqual([
            { source: "app-web", target: "app-api" },
            { source: "app-api", target: "app-db" },
        ]);
    });

    it("draws a line to a database named in the dashboard, by its lowercase name", () => {
        expect(
            getProjectNetworkDependencies(
                new Map<string, Record<string, string>>([
                    ["app-web", { DATABASE_URL: ref("postgresql.DATABASE_URL") }],
                ]),
                [
                    { id: "app-web", name: "Web" },
                    { id: "app-pg", name: "PostgreSQL" },
                ],
            ),
        ).toEqual([{ source: "app-web", target: "app-pg" }]);
    });
});

describe("getAppConnections", () => {
    it("names the Apps one App reaches and the variables that reach each", () => {
        const apps = [
            { id: "api", name: "api" },
            { id: "db", name: "postgres" },
            { id: "cache", name: "redis" },
            { id: "web", name: "web" },
        ];
        expect(
            getAppConnections(
                "api",
                {
                    DATABASE_URL: ref("postgres.DATABASE_URL"),
                    DIRECT_URL: "postgres://svc-db:5432/app",
                    REDIS_URL: "redis://svc-cache:6379",
                    SELF: ref("api.URL"),
                    PLAIN: "value",
                },
                apps,
            ),
        ).toEqual([
            { appId: "db", name: "postgres", variables: ["DATABASE_URL", "DIRECT_URL"] },
            { appId: "cache", name: "redis", variables: ["REDIS_URL"] },
        ]);
        expect(getAppConnections("web", {}, apps)).toEqual([]);
    });
});
