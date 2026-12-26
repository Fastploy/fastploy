import * as fc from "fast-check";
import { createTestApp } from "@/__tests__/app-test.utils";
import { DeploymentFailedException } from "@/shared/model/service.exception.model";
import { referenceName, referenceVariable } from "@/shared/utils/reference-variable.utils";
import { ResourceNameUtils } from "@/shared/utils/resource-name.utils";
import {
    appsByReferenceName,
    assertReferencesResolved,
    deliveredVariables,
    referenceVariables,
    resolveDeploymentVariables,
    withPortVariable,
} from "./deployment-variables.utils";

/** `${{environment.NAME}}`, spelled out so it isn't mistaken for a template placeholder. */
const ref = (inner: string) => ["$", "{{", inner, "}}"].join("");
const literal = ["$(HOME) $$ $", "{X}"].join("");

describe("resolveDeploymentVariables", () => {
    it("replaces Environment references and leaves other text alone", () => {
        const { variables, missing, overridden } = resolveDeploymentVariables({
            app: {
                API_URL: `${ref("environment.API_URL")}/v1`,
                NAME: "web=1",
                RAW: ref(" environment.TOKEN "),
                LITERAL: literal,
            },
            shared: { API_URL: "https://api", TOKEN: "a=$b" },
        });

        expect(variables).toEqual({
            API_URL: "https://api/v1",
            NAME: "web=1",
            RAW: "a=$b",
            LITERAL: literal,
        });
        expect(missing).toEqual([]);
        expect(overridden).toEqual([]);
    });

    it("resolves a missing reference to empty and reports its name once", () => {
        const { variables, missing } = resolveDeploymentVariables({
            app: { DB: ref("environment.DATABASE_URL"), DB2: ref("environment.DATABASE_URL") },
            shared: {},
        });

        expect(variables).toEqual({ DB: "", DB2: "" });
        expect(missing).toEqual(["DATABASE_URL"]);
    });

    it("gives App variables precedence over external values and names what they replaced", () => {
        const { variables, overridden } = resolveDeploymentVariables({
            external: { TOKEN: "vault", ONLY_EXTERNAL: ref("environment.X"), REGION: "eu" },
            app: { TOKEN: "app", REGION: ref("environment.REGION") },
            shared: { REGION: "us", X: "never" },
        });

        expect(variables).toEqual({ TOKEN: "app", ONLY_EXTERNAL: ref("environment.X"), REGION: "us" });
        expect(overridden).toEqual(["TOKEN", "REGION"]);
    });
});

describe("deliveredVariables", () => {
    it("adds the default PORT of an App built from source to its resolved variables", () => {
        const app = createTestApp({
            sourceType: "GITHUB",
            appPorts: [{ port: 3000 }],
            variables: { API: ref("environment.API"), TOKEN: "app" },
            environment: { ...createTestApp().environment, sharedVariables: { API: "https://api" } },
        } as never);

        expect(deliveredVariables(app, { TOKEN: "vault", REGION: "eu" })).toEqual({
            variables: { TOKEN: "app", REGION: "eu", API: "https://api", PORT: "3000" },
            overridden: ["TOKEN"],
            missing: [],
            unresolved: [],
        });
        expect(deliveredVariables({ ...app, environment: { ...app.environment, sharedVariables: undefined } })).toEqual(
            { variables: { API: "", TOKEN: "app", PORT: "3000" }, overridden: [], missing: ["API"], unresolved: [] },
        );
    });

    it("resolves reference variables from the snapshot's service variables", () => {
        const app = createTestApp({
            variables: { DATABASE_URL: ref("db.DATABASE_URL") },
            environment: {
                ...createTestApp().environment,
                serviceVariables: { db: { DATABASE_URL: "postgresql://db" } },
            },
        } as never);

        expect(deliveredVariables(app).variables).toMatchObject({ DATABASE_URL: "postgresql://db" });
    });
});

describe("reference variables", () => {
    it("resolves each reference from the service that offers it, next to Environment references", () => {
        const { variables, unresolved, missing } = resolveDeploymentVariables({
            app: {
                URL: `${ref("db.DATABASE_URL")}?schema=${ref("environment.SCHEMA")}`,
                CACHE: ref(" cache-1.URL "),
            },
            shared: { SCHEMA: "public" },
            services: { db: { DATABASE_URL: "postgresql://db/app" }, "cache-1": { URL: "redis://cache" } },
        });

        expect(variables).toEqual({ URL: "postgresql://db/app?schema=public", CACHE: "redis://cache" });
        expect(unresolved).toEqual([]);
        expect(missing).toEqual([]);
    });

    it("reports references no service answers, once each, and leaves them empty", () => {
        const { variables, unresolved } = resolveDeploymentVariables({
            app: { A: ref("db.NOPE"), B: ref("db.NOPE"), C: ref("ghost.URL") },
            shared: {},
            services: { db: { DATABASE_URL: "x" } },
        });

        expect(variables).toEqual({ A: "", B: "", C: "" });
        expect(unresolved).toEqual(["db.NOPE", "ghost.URL"]);
    });

    it("lists reference variables without the Environment scope or names that are not DNS labels", () => {
        expect(
            referenceVariables([
                `${ref("db.DATABASE_URL")} ${ref("environment.X")} ${ref("db.DATABASE_URL")}`,
                ref("worker.QUEUE"),
                ref("Web App.URL"),
            ]),
        ).toEqual([
            { service: "db", name: "DATABASE_URL" },
            { service: "worker", name: "QUEUE" },
        ]);
    });

    it("resolves a reference typed as the App is called, and reports one no App answers", () => {
        const apps = appsByReferenceName([{ id: "app-postgre-sql-08565487", name: "PostgreSQL" }]);
        expect(apps.get("PostgreSQL")?.name).toBe("PostgreSQL");
        expect(referenceVariables([ref("PostgreSQL.DATABASE_URL")])).toEqual([
            { service: "PostgreSQL", name: "DATABASE_URL" },
        ]);
        const { variables, unresolved } = resolveDeploymentVariables({
            app: { DATABASE_URL: ref("PostgreSQL.DATABASE_URL"), OTHER: ref("Postgres.DATABASE_URL") },
            shared: {},
            services: { PostgreSQL: { DATABASE_URL: "postgresql://db" } },
        });
        expect(variables).toEqual({ DATABASE_URL: "postgresql://db", OTHER: "" });
        expect(unresolved).toEqual(["Postgres.DATABASE_URL"]);
    });

    it("fails a Deployment with unresolved references and names them", () => {
        expect(() => assertReferencesResolved({ unresolved: [] })).not.toThrow();
        expect(() => assertReferencesResolved({ unresolved: ["db.X", "cache.URL"] })).toThrow(
            new DeploymentFailedException(
                "These references name no service or variable in this Environment: db.X, cache.URL.",
            ),
        );
    });
});

describe("reference properties", () => {
    const variableName = fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,20}$/);
    /** App names as people type them in the dashboard, so some start with a digit, such as "1Password". */
    const appName = fc.oneof(fc.string({ maxLength: 30 }), fc.stringMatching(/^[0-9A-Za-z][0-9A-Za-z ._-]{0,29}$/));

    it("leaves a value without references unchanged", async () => {
        await fc.assert(
            fc.property(
                fc.string().filter((value) => !value.includes("{{")),
                (value) => {
                    const { variables, missing, unresolved } = resolveDeploymentVariables({
                        app: { X: value },
                        shared: {},
                    });
                    expect(variables.X).toBe(value);
                    expect([...missing, ...unresolved]).toEqual([]);
                },
            ),
        );
    });

    it("resolves the reference the dashboard shows for any App to the value that App offers", async () => {
        await fc.assert(
            fc.property(
                appName
                    .map((name) => ({ id: ResourceNameUtils.toAppId(name), name }))
                    .filter((app) => referenceName(app) !== "environment"),
                variableName,
                fc.string(),
                (app, offered, value) => {
                    const service = referenceName(app);
                    expect(appsByReferenceName([app]).get(service)).toBe(app);
                    const reference = referenceVariable(service, offered);
                    expect(referenceVariables([`a ${reference} b`])).toEqual([{ service, name: offered }]);
                    const resolved = resolveDeploymentVariables({
                        app: { X: `a ${reference} b` },
                        shared: {},
                        services: { [service]: { [offered]: value } },
                    });
                    expect(resolved.variables.X).toBe(`a ${value} b`);
                    expect(resolved.unresolved).toEqual([]);
                },
            ),
        );
    });
});

it("tells source-built Apps which port to listen on, unless PORT is already set or the App is an image", () => {
    const gitApp = (patch = {}) =>
        createTestApp({ sourceType: "GITHUB", appPorts: [{ port: 80 }], domains: [], ...patch } as never);

    expect(withPortVariable(gitApp(), { A: "1" })).toEqual({ A: "1", PORT: "80" });
    expect(withPortVariable(gitApp({ domains: [{ port: 8080 }] }), {})).toEqual({ PORT: "8080" });
    expect(withPortVariable(gitApp(), { PORT: "3000" })).toEqual({ PORT: "3000" });
    expect(withPortVariable(gitApp({ appPorts: [] }), {})).toEqual({});
    expect(
        withPortVariable(
            createTestApp({ sourceType: "CONTAINER", appPorts: [{ port: 80 }], domains: [] } as never),
            {},
        ),
    ).toEqual({});
});
