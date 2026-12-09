const mocks = vi.hoisted(() => ({
    findUniqueOrThrow: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
    withMutableApp: vi.fn(),
    publish: vi.fn(),
    assertEditable: vi.fn(),
    assertUnmanaged: vi.fn(),
}));

vi.mock("../utils/live-changes.utils", () => ({ liveChanges: { publish: mocks.publish } }));
vi.mock("../adapters/db.client", () => {
    const app = { findUniqueOrThrow: mocks.findUniqueOrThrow, findMany: mocks.findMany, update: mocks.update };
    return {
        default: {
            client: {
                app,
                $transaction: (operation: (tx: unknown) => Promise<unknown>) => operation({ app }),
            },
        },
    };
});
vi.mock("../deployments/app-deployment.service", () => ({ default: { withMutableApp: mocks.withMutableApp } }));
vi.mock("./app-source-ownership.service", () => ({
    default: { assertEditable: mocks.assertEditable, assertUnmanaged: mocks.assertUnmanaged },
}));

import { EnvVarUtils } from "../utils/env-var.utils";
import appVariablesService from "./app-variables.service";

describe("AppVariablesService", () => {
    let stored: string;

    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv("FP_ENCRYPTION_KEY", "test-key");
        stored = EnvVarUtils.encrypt({ TOKEN: "secret", PEM: "a\nb" });
        mocks.findUniqueOrThrow.mockImplementation(async () => ({ encryptedVariables: stored, projectId: "p-1" }));
        mocks.withMutableApp.mockImplementation((_appId, operation) => operation());
        mocks.update.mockImplementation(async ({ data }) => {
            stored = data.encryptedVariables;
        });
    });
    afterEach(() => vi.unstubAllEnvs());

    it("shows readers names only and writers the editable text with its revision", async () => {
        expect((await appVariablesService.getViews("app-1", false)).app).toEqual({ names: ["TOKEN", "PEM"] });

        const view = (await appVariablesService.getViews("app-1", true)).app;
        expect(view.names).toEqual(["TOKEN", "PEM"]);
        expect(view.form?.variables).toBe("TOKEN=secret\nPEM='a\nb'");
        expect(view.form?.revision).toMatch(/^[\w-]{43}$/);
    });

    it("sets and removes single variables under the App's lock, keeping the others", async () => {
        const names = await appVariablesService.setValues("app-1", { NEW: "value", TOKEN: null });

        expect(names).toEqual(["PEM", "NEW"]);
        expect(EnvVarUtils.decrypt(stored)).toEqual({ PEM: "a\nb", NEW: "value" });
        expect(mocks.withMutableApp).toHaveBeenCalledWith("app-1", expect.any(Function), expect.anything());
        expect(mocks.publish).toHaveBeenCalled();
    });

    it("connects to a database by its reference once, keeping the other variables", async () => {
        const postgres = { id: "db-1", name: "postgres", appType: "POSTGRES" };
        expect(await appVariablesService.connectToDatabase("app-1", postgres)).toBe("DATABASE_URL");
        const connected = EnvVarUtils.decrypt(stored);
        expect(connected).toMatchObject({ TOKEN: "secret", DATABASE_URL: ["$", "{{postgres.DATABASE_URL}}"].join("") });

        expect(await appVariablesService.connectToDatabase("app-1", postgres)).toBe("DATABASE_URL");
        expect(EnvVarUtils.decrypt(stored)).toEqual(connected);
    });

    it("asks the fastploy.yaml guard about exactly the names a write changes, before storing them", async () => {
        await appVariablesService.setValues("app-1", { NEW: "value", TOKEN: "secret", PEM: null }, "app", {
            source: "stack",
        });
        expect(mocks.assertUnmanaged).toHaveBeenCalledWith(expect.anything(), "app-1", ["env.PEM", "env.NEW"], {
            source: "stack",
        });

        mocks.assertUnmanaged.mockRejectedValueOnce(new Error("API_URL is managed by fastploy.yaml"));
        await expect(appVariablesService.setValues("app-1", { API_URL: "x" }, "preview")).rejects.toThrow(
            "API_URL is managed by fastploy.yaml",
        );
        expect(mocks.assertUnmanaged).toHaveBeenLastCalledWith(expect.anything(), "app-1", ["env.API_URL"], undefined);
        expect(EnvVarUtils.decrypt(stored)).toEqual({ TOKEN: "secret", NEW: "value" });
    });

    it("refuses single variables with names the editor would refuse, and on previews", async () => {
        await expect(appVariablesService.setValues("app-1", { "BAD-NAME": "x" })).rejects.toThrow(
            "not a valid variable name",
        );
        mocks.findUniqueOrThrow.mockResolvedValueOnce({ previewSourceApp: { encryptedPreviewVariables: null } });
        await expect(appVariablesService.setValues("app-1", { A: "1" })).rejects.toThrow(
            "A preview deploys with its App's Preview variables.",
        );
    });

    it("saves under the App's lock, returns the stored text and a new revision", async () => {
        const { form } = (await appVariablesService.getViews("app-1", true)).app;
        const text = "export PEM='x\ny'\n# gone after save\nNEW=\"$HOME\"";

        const saved = await appVariablesService.save("app-1", { variables: text, revision: form?.revision ?? "" });

        expect(mocks.withMutableApp).toHaveBeenCalledWith("app-1", expect.any(Function), expect.anything());
        expect(EnvVarUtils.decrypt(stored)).toEqual({ PEM: "x\ny", NEW: "$HOME" });
        // parseEnv sorts names, so saved text comes back sorted and without comments.
        expect(saved.variables).toBe("NEW=$HOME\nPEM='x\ny'");
        expect(saved.revision).not.toBe(form?.revision);
        expect(mocks.publish).toHaveBeenCalledWith({ topic: "app", id: "app-1", projectId: "p-1" });
    });

    it("rejects a form loaded before someone else saved", async () => {
        const { form } = (await appVariablesService.getViews("app-1", true)).app;
        await appVariablesService.save("app-1", { variables: "A=1", revision: form?.revision ?? "" });

        await expect(
            appVariablesService.save("app-1", { variables: "B=2", revision: form?.revision ?? "" }),
        ).rejects.toThrow("These variables changed since you opened them.");
        expect(EnvVarUtils.decrypt(stored)).toEqual({ A: "1" });
    });

    it("rejects invalid text before taking the lock", async () => {
        await expect(appVariablesService.save("app-1", { variables: "1BAD=x", revision: "r" })).rejects.toThrow(
            "not a valid variable name",
        );
        expect(mocks.withMutableApp).not.toHaveBeenCalled();
    });

    it("decrypts several Apps' variables for server-side analysis", async () => {
        mocks.findMany.mockResolvedValue([
            { id: "a", encryptedVariables: stored },
            { id: "b", encryptedVariables: null },
        ]);

        expect(await appVariablesService.getForApps(["a", "b"])).toEqual(
            new Map([
                ["a", { TOKEN: "secret", PEM: "a\nb" }],
                ["b", {}],
            ]),
        );
    });

    it("keeps Preview variables apart from the App's variables, with their own revision", async () => {
        let preview = EnvVarUtils.encrypt({ API_URL: "https://staging.example.com" });
        mocks.findUniqueOrThrow.mockImplementation(async () => ({
            encryptedVariables: stored,
            encryptedPreviewVariables: preview,
            previewSourceApp: null,
            projectId: "p-1",
        }));
        mocks.update.mockImplementation(async ({ data }) => {
            expect(data).not.toHaveProperty("encryptedVariables");
            preview = data.encryptedPreviewVariables;
        });

        expect((await appVariablesService.getViews("app-1", false)).preview).toEqual({ names: ["API_URL"] });
        const { form } = (await appVariablesService.getViews("app-1", true)).preview;
        expect(form?.variables).toBe("API_URL=https://staging.example.com");
        const appForm = (await appVariablesService.getViews("app-1", true)).app.form;
        expect(form?.revision).not.toBe(appForm?.revision);

        await expect(
            appVariablesService.save("app-1", { variables: "A=1", revision: appForm?.revision ?? "" }, "preview"),
        ).rejects.toThrow("These variables changed since you opened them.");
        await appVariablesService.save(
            "app-1",
            { variables: "API_URL=https://pr.example.com", revision: form?.revision ?? "" },
            "preview",
        );
        expect(EnvVarUtils.decrypt(preview)).toEqual({ API_URL: "https://pr.example.com" });
        expect(EnvVarUtils.decrypt(stored)).toEqual({ TOKEN: "secret", PEM: "a\nb" });
    });

    it("gives a preview the names of its App's Preview variables and no variables of its own", async () => {
        mocks.findUniqueOrThrow.mockImplementation(async () => ({
            encryptedVariables: null,
            encryptedPreviewVariables: null,
            previewSourceApp: { encryptedPreviewVariables: EnvVarUtils.encrypt({ API_URL: "https://pr" }) },
            projectId: "p-1",
        }));

        expect(await appVariablesService.getViews("preview-12", true)).toEqual({
            app: { names: ["API_URL"] },
            preview: { names: ["API_URL"] },
        });
        await expect(appVariablesService.save("preview-12", { variables: "TOKEN=x", revision: "r" })).rejects.toThrow(
            "A preview deploys with its App's Preview variables. Change them in the App's settings.",
        );
        expect(mocks.update).not.toHaveBeenCalled();
    });

    it("stores a Zeeli Vault selection under the App's lock and drops the old selection's hash", async () => {
        mocks.update.mockResolvedValue({ projectId: "p-1" });

        expect(
            await appVariablesService.saveVaultSelection("app-1", {
                vaultSelection: "SELECTED",
                vaultKeys: ["B", "A", "B"],
            }),
        ).toEqual({ vaultSelection: "SELECTED", vaultKeys: ["A", "B"] });
        expect(mocks.withMutableApp).toHaveBeenCalledWith("app-1", expect.any(Function));
        expect(mocks.assertEditable).toHaveBeenCalledWith(expect.anything(), "app-1", {
            vaultSelection: "SELECTED",
            vaultKeys: ["A", "B"],
        });
        expect(mocks.update).toHaveBeenCalledWith({
            where: { id: "app-1" },
            data: { vaultSelection: "SELECTED", vaultKeys: ["A", "B"], vaultDigest: null, vaultDigestVersion: null },
            select: { projectId: true },
        });
        expect(mocks.publish).toHaveBeenCalledWith({ topic: "app", id: "app-1", projectId: "p-1" });

        await appVariablesService.saveVaultSelection("app-1", { vaultSelection: "ALL", vaultKeys: ["A"] });
        expect(mocks.update).toHaveBeenLastCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ vaultSelection: "ALL", vaultKeys: [] }) }),
        );

        mocks.update.mockRejectedValueOnce(new Error("offline"));
        mocks.publish.mockClear();
        await expect(
            appVariablesService.saveVaultSelection("app-1", { vaultSelection: "NONE", vaultKeys: [] }),
        ).rejects.toThrow("offline");
        expect(mocks.publish).toHaveBeenCalledExactlyOnceWith({ topic: "app", id: "app-1", projectId: undefined });
    });

    describe("variables used at build", () => {
        let marked: string[];
        beforeEach(() => {
            marked = ["NPM_TOKEN"];
            mocks.findUniqueOrThrow.mockImplementation(async () => ({ buildVariableNames: marked, projectId: "p-1" }));
            mocks.update.mockImplementation(async ({ data }) => {
                marked = data.buildVariableNames;
            });
        });

        it("stores the list under the App's lock, each name once and without automatic names", async () => {
            expect(
                await appVariablesService.saveBuildVariableNames("app-1", ["SENTRY", "VITE_API", "A", "SENTRY"]),
            ).toEqual(["A", "SENTRY"]);
            expect(mocks.withMutableApp).toHaveBeenCalledWith("app-1", expect.any(Function));
            expect(mocks.assertEditable).toHaveBeenCalledWith(expect.anything(), "app-1", {
                buildVariableNames: ["A", "SENTRY"],
            });
            expect(mocks.update).toHaveBeenCalledWith({
                where: { id: "app-1" },
                data: { buildVariableNames: ["A", "SENTRY"] },
            });
            expect(mocks.publish).toHaveBeenCalledWith({ topic: "app", id: "app-1", projectId: "p-1" });
        });

        it("marks and unmarks names, keeping the others", async () => {
            expect(await appVariablesService.markBuildVariables("app-1", { SENTRY: true, A: true })).toEqual([
                "A",
                "NPM_TOKEN",
                "SENTRY",
            ]);
            expect(await appVariablesService.markBuildVariables("app-1", { NPM_TOKEN: false, MISSING: false })).toEqual(
                ["A", "SENTRY"],
            );
        });

        it("writes nothing when fastploy.yaml sets the list", async () => {
            mocks.assertEditable.mockRejectedValueOnce(new Error("managed by fastploy.yaml"));
            await expect(appVariablesService.saveBuildVariableNames("app-1", [])).rejects.toThrow("managed");
            expect(mocks.update).not.toHaveBeenCalled();
            expect(mocks.publish).toHaveBeenCalledWith({ topic: "app", id: "app-1", projectId: "p-1" });
        });
    });
});
