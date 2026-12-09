const mocks = vi.hoisted(() => ({
    resolve: vi.fn(),
    save: vi.fn(),
    saveBuildNames: vi.fn(),
    saveSelection: vi.fn(),
    keyNames: vi.fn(),
    connect: vi.fn(),
    getApp: vi.fn(),
}));
vi.mock("@/server/apps/app.service", () => ({ default: { getByIdOrUndefined: mocks.getApp } }));
vi.mock("@/api/resolvers", () => ({ resolve: mocks.resolve }));
vi.mock("@/api/authorize", () => ({ authorize: vi.fn(), requireOperator: vi.fn() }));
vi.mock("@/server/apps/app-variables.service", () => ({
    default: {
        save: mocks.save,
        saveBuildVariableNames: mocks.saveBuildNames,
        saveVaultSelection: mocks.saveSelection,
        connectToDatabase: mocks.connect,
    },
}));
vi.mock("@/server/connections/zeeli-vault-link.service", () => ({ default: { keyNames: mocks.keyNames } }));

import { appRoutesUnderTest } from "./app-routes-test.utils";
import { appVariablesRoutes } from "./app-variables.routes";

const APP = "demo-app";
const call = appRoutesUnderTest(appVariablesRoutes);

beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolve.mockResolvedValue({ rows: { app: { id: APP, environmentId: "production" } }, subject: {} });
});

it("saves the variables at their revision and answers them as stored", async () => {
    mocks.save.mockResolvedValue({ variables: "A=1", revision: "r2" });
    const { status, body } = await call("POST", `/apps/${APP}/variables`, { variables: "A=1", revision: "r1" });
    expect({ status, body }).toEqual({ status: 200, body: { variables: "A=1", revision: "r2" } });
    expect(mocks.save).toHaveBeenCalledWith(APP, expect.objectContaining({ variables: "A=1", revision: "r1" }));
});

it("refuses variables without text", async () => {
    expect((await call("POST", `/apps/${APP}/variables`, { revision: "r1" })).status).toBe(422);
});

it("answers the build variable names as stored", async () => {
    mocks.saveBuildNames.mockResolvedValue(["API_URL"]);
    const { body } = await call("POST", `/apps/${APP}/build-variable-names`, { buildVariableNames: ["API_URL"] });
    expect(body).toEqual({ buildVariableNames: ["API_URL"] });
    expect(mocks.saveBuildNames).toHaveBeenCalledWith(APP, ["API_URL"]);
});

it("lists the linked Zeeli Vault's key names in the App's Environment, and saves the selection", async () => {
    mocks.keyNames.mockResolvedValue(["STRIPE_SECRET_KEY"]);
    expect((await call("GET", `/apps/${APP}/zeeli-vault/keys`)).body).toEqual(["STRIPE_SECRET_KEY"]);
    expect(mocks.keyNames).toHaveBeenCalledWith("org-1", "production");

    mocks.saveSelection.mockResolvedValue({ vaultSelection: "SELECTED", vaultKeys: ["STRIPE_SECRET_KEY"] });
    const selection = { vaultSelection: "SELECTED", vaultKeys: ["STRIPE_SECRET_KEY"] };
    expect((await call("POST", `/apps/${APP}/zeeli-vault/selection`, selection)).body).toEqual(selection);
    expect(mocks.saveSelection).toHaveBeenCalledWith(APP, selection);
});

it("connects the App to a database of its Environment, and refuses any other App", async () => {
    const database = { id: "db", name: "postgres", appType: "POSTGRES", environmentId: "production" };
    mocks.getApp.mockResolvedValue(database);
    mocks.connect.mockResolvedValue("DATABASE_URL");
    const connect = () => call("POST", `/apps/${APP}/database-connections`, { databaseAppId: "db" });
    expect((await connect()).body).toEqual({ variable: "DATABASE_URL" });
    expect(mocks.connect).toHaveBeenCalledWith(APP, database);

    for (const other of [{ ...database, environmentId: "staging" }, { ...database, appType: "APP" }, undefined]) {
        mocks.connect.mockClear();
        mocks.getApp.mockResolvedValue(other);
        expect((await connect()).status).toBe(400);
        expect(mocks.connect).not.toHaveBeenCalled();
    }
});
