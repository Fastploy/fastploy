const mocks = vi.hoisted(() => ({
    resolve: vi.fn(),
    execution: vi.fn(),
    save: vi.fn(),
    requestDeploy: vi.fn(),
    prepare: vi.fn(),
    apply: vi.fn(),
    connection: vi.fn(),
    assertEditable: vi.fn(),
    setPublicState: vi.fn(),
    signal: vi.fn(),
    list: vi.fn(),
    install: vi.fn(),
    remove: vi.fn(),
}));
vi.mock("@/api/resolvers", () => ({ resolve: mocks.resolve }));
vi.mock("@/api/authorize", () => ({ authorize: vi.fn(), requireOperator: vi.fn() }));
vi.mock("@/server/apps/app.service", () => ({
    default: { getExtendedForExecution: mocks.execution, save: mocks.save, requestDeploy: mocks.requestDeploy },
}));
vi.mock("@/server/apps/app-template.utils", () => ({
    AppTemplateUtils: {
        getDatabaseModelFromApp: () => ({
            databaseName: "shop",
            username: "app",
            password: "pw",
            hostname: "svc-db",
            port: 5432,
            internalConnectionUrl: "postgresql://direct",
        }),
    },
}));
vi.mock("@/server/apps/connection-pooler.service", () => ({ default: { prepareDatabase: mocks.prepare } }));
vi.mock("@/server/apps/connection-pooler.utils", () => ({
    pooledConnectionUrls: () => ({ transaction: "postgresql://transaction", session: "postgresql://session" }),
}));
vi.mock("@/server/apps/postgres-extension.service", () => ({
    default: { list: mocks.list, install: mocks.install, remove: mocks.remove },
}));
vi.mock("@/server/apps/public-database.service", () => ({
    default: {
        connection: mocks.connection,
        apply: mocks.apply,
        assertEditable: mocks.assertEditable,
        setPublicState: mocks.setPublicState,
    },
}));
vi.mock("@/server/compute/security-policy.service", () => ({ signalCompute: mocks.signal }));
vi.mock("@/server/deployments/deployment-origin.utils", () => ({
    originOf: async (_identity: unknown, trigger: string) => ({ trigger, triggeredBy: "Alex" }),
}));

import { DeploymentFailedException } from "@/shared/model/service.exception.model";
import { appDatabaseRoutes } from "./app-database.routes";
import { appRoutesUnderTest } from "./app-routes-test.utils";

const call = appRoutesUnderTest(appDatabaseRoutes);
const resolveApp = (appType: string) =>
    mocks.resolve.mockResolvedValue({ rows: { app: { id: "db", appType } }, subject: {} });

beforeEach(() => {
    vi.clearAllMocks();
    resolveApp("POSTGRES");
});

describe("a database's settings", () => {
    it("answers its credentials, with the pooled URLs only while pooling is on", async () => {
        mocks.execution.mockResolvedValueOnce({ id: "db", connectionPooling: false });
        mocks.connection.mockReturnValue(undefined);
        const plain = await call("POST", "/apps/db/database/credentials", {});
        expect(plain.status).toBe(200);
        expect(plain.body).toMatchObject({ password: "pw", internalConnectionUrl: "postgresql://direct" });
        expect(plain.body).not.toHaveProperty("pooled");

        mocks.execution.mockResolvedValueOnce({ id: "db", connectionPooling: true });
        const pooled = await call("POST", "/apps/db/database/credentials", {});
        expect(pooled.body).toMatchObject({ pooled: { transaction: "postgresql://transaction" } });
    });

    it("saves pooling for PostgreSQL only, preparing the database before it turns on", async () => {
        mocks.execution.mockResolvedValue({ id: "db" });
        const on = { connectionPooling: true, connectionPoolSize: 20 };
        expect((await call("POST", "/apps/db/database/pooling", on)).status).toBe(200);
        expect(mocks.prepare).toHaveBeenCalledOnce();
        expect(mocks.save).toHaveBeenCalledWith({ id: "db", ...on });
        expect(mocks.apply).toHaveBeenCalledOnce();

        resolveApp("MYSQL");
        const refused = await call("POST", "/apps/db/database/pooling", on);
        expect(refused.status).toBe(400);
        expect(JSON.stringify(refused.body)).toContain("Only PostgreSQL databases");
    });

    it("redeploys a database that serves its own TLS to open it, and applies the proxy for the rest", async () => {
        mocks.setPublicState.mockResolvedValueOnce({ appType: "MYSQL", computeId: "compute-1" });
        expect((await call("POST", "/apps/db/database/public-access", { enabled: true })).status).toBe(200);
        expect(mocks.requestDeploy).toHaveBeenCalledWith("db", false, undefined, undefined, {
            trigger: "settings",
            triggeredBy: "Alex",
        });
        expect(mocks.signal).toHaveBeenCalledWith("compute-1");

        mocks.setPublicState.mockResolvedValueOnce({ appType: "POSTGRES", computeId: "compute-1" });
        mocks.execution.mockResolvedValue({ id: "db" });
        await call("POST", "/apps/db/database/public-access", { enabled: false });
        expect(mocks.requestDeploy).toHaveBeenCalledOnce();
        expect(mocks.apply).toHaveBeenCalledOnce();
    });

    it("answers opening a database whose redeploy cannot succeed with its reason", async () => {
        mocks.setPublicState.mockResolvedValueOnce({ appType: "MYSQL", computeId: "compute-1" });
        mocks.requestDeploy.mockRejectedValueOnce(
            new DeploymentFailedException("The image cannot be pulled.", "IMAGE"),
        );
        const failed = await call("POST", "/apps/db/database/public-access", { enabled: true });
        expect(failed.status).toBe(400);
        expect(JSON.stringify(failed.body)).toContain("The image cannot be pulled.");
    });

    it("lists, installs and removes extensions by a name it checks", async () => {
        mocks.list.mockResolvedValue([{ name: "vector", defaultVersion: "0.8.1", comment: "vectors" }]);
        expect((await call("GET", "/apps/db/database/extensions")).body).toEqual([
            { name: "vector", defaultVersion: "0.8.1", comment: "vectors" },
        ]);
        expect((await call("POST", "/apps/db/database/extensions", { name: "vector" })).status).toBe(200);
        expect(mocks.install).toHaveBeenCalledWith("db", "vector");
        expect((await call("DELETE", "/apps/db/database/extensions?name=vector")).status).toBe(200);
        expect(mocks.remove).toHaveBeenCalledWith("db", "vector");
        expect((await call("POST", "/apps/db/database/extensions", { name: "DROP TABLE" })).status).toBe(422);
    });
});
