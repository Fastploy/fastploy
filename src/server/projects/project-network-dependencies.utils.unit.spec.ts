import { getEnvironmentConnections } from "./project-network-dependencies.utils";

const ref = (inner: string) => ["$", "{{", inner, "}}"].join("");
const app = (id: string, name: string, variables: Record<string, string> = {}) => ({
    id,
    name,
    environmentId: "production",
    variables,
});

describe("getEnvironmentConnections", () => {
    it("follows references by an App's name or its reference name, once per pair, naming the variables", () => {
        const apps = [
            app("app-web", "Web", {
                API_URL: `http://${ref("api.HOST")}:${ref("api.PORT")}`,
                SELF: ref("web.URL"),
                DATABASE_URL: ref("PostgreSQL.DATABASE_URL"),
                DIRECT_URL: ref("postgresql.DATABASE_URL"),
            }),
            app("app-api", "api", { SHARED: ref("environment.DOMAIN"), GONE: ref("missing.URL") }),
            app("app-pg", "PostgreSQL"),
        ];

        expect(getEnvironmentConnections(apps, {})).toEqual([
            { source: "app-web", target: "app-api", variables: ["API_URL"] },
            { source: "app-web", target: "app-pg", variables: ["DATABASE_URL", "DIRECT_URL"] },
        ]);
    });

    it("finds an App's private domain and its connection pooler's anywhere in a value", () => {
        const apps = [
            app("web", "web", { SELF: "svc-web", DB: "SVC-DB:5432", CONFIG: "line one\nhost=svc-pgb-db" }),
            app("db", "db"),
        ];

        expect(getEnvironmentConnections(apps, {})).toEqual([
            { source: "web", target: "db", variables: ["CONFIG", "DB"] },
        ]);
    });

    it("finds an App's own name only where a host goes", () => {
        const apps = [
            app("worker", "worker", {
                DATABASE_URL: "postgres://app:secret@db:5432/app",
                API_URL: "http://api:3000/v1",
                CACHE: "cache:6379",
                REPLICAS: "mongodb://db:27017,web:27017",
                DB_HOST: "db",
                ROLE: "web",
                SITE: "https://api.example.com",
                QUEUE: "cache-jobs",
            }),
            app("db", "db"),
            app("api", "api"),
            app("cache", "cache"),
            app("web", "web"),
        ];

        expect(getEnvironmentConnections(apps, {})).toEqual([
            { source: "worker", target: "db", variables: ["DATABASE_URL", "DB_HOST", "REPLICAS"] },
            { source: "worker", target: "api", variables: ["API_URL"] },
            { source: "worker", target: "cache", variables: ["CACHE"] },
            { source: "worker", target: "web", variables: ["REPLICAS"] },
        ]);
    });

    it("reads a URL's host past its user name, and reads `@` as a host only inside a URL", () => {
        const apps = [
            app("api", "api", {
                DATABASE_URL: "postgres://postgres:secret@svc-other:5432/app",
                SMTP_FROM: "noreply@mail",
                ADMIN: "mailto:admin@mail",
                CACHE_URL: "redis://default@cache:6379",
                PROXY: "http://postgres@mail",
            }),
            app("postgres", "postgres"),
            app("mail", "mail"),
            app("cache", "cache"),
            app("other", "other"),
        ];

        expect(getEnvironmentConnections(apps, {})).toEqual([
            { source: "api", target: "mail", variables: ["PROXY"] },
            { source: "api", target: "cache", variables: ["CACHE_URL"] },
            { source: "api", target: "other", variables: ["DATABASE_URL"] },
        ]);
    });

    it("reads the shared variables an App's values reference", () => {
        const apps = [
            app("api", "api", { DATABASE_URL: ref("environment.DATABASE_URL"), OTHER: ref("environment.MISSING") }),
            app("db", "db"),
        ];

        expect(getEnvironmentConnections(apps, { DATABASE_URL: "postgres://svc-db:5432/app" })).toEqual([
            { source: "api", target: "db", variables: ["DATABASE_URL"] },
        ]);
    });

    it("finds a Stack service name the private DNS answers, and a name a Stack alias took for another App", () => {
        const at = new Date("2026-01-01T00:00:00Z");
        const apps = [
            app("web", "web", { DATABASE_URL: "postgres://postgres:5432/app", CACHE_HOST: "redis" }),
            app("database", "postgres"),
            app("cache", "cache"),
        ];
        const aliases = [
            { appId: "cache", name: "redis", createdAt: at },
            { appId: "cache", name: "postgres", createdAt: at },
        ];

        expect(getEnvironmentConnections(apps, {}, aliases)).toEqual([
            { source: "web", target: "cache", variables: ["CACHE_HOST", "DATABASE_URL"] },
        ]);
    });

    it("adds a Stack's dependencies without a variable, keeping the variables of the same pair", () => {
        const apps = [app("web", "web", { API_URL: "http://api:3000" }), app("api", "api"), app("db", "db")];

        expect(
            getEnvironmentConnections(
                apps,
                {},
                [],
                [
                    { source: "web", target: "api" },
                    { source: "api", target: "db" },
                    { source: "api", target: "elsewhere" },
                ],
            ),
        ).toEqual([
            { source: "web", target: "api", variables: ["API_URL"] },
            { source: "api", target: "db", variables: [] },
        ]);
    });
});
