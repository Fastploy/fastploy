import { receivesZeeliVaultValues, selectedZeeliVaultKeys, zeeliVaultSelectionFormZodModel } from "./zeeli-vault.model";

describe("Zeeli Vault selection", () => {
    it("reads Vault for Apps that select all or some keys, never for databases", () => {
        const app = { appType: "APP", vaultSelection: "ALL", vaultKeys: [] };
        expect(receivesZeeliVaultValues(app)).toBe(true);
        expect(receivesZeeliVaultValues({ ...app, vaultSelection: "SELECTED", vaultKeys: ["A"] })).toBe(true);
        expect(receivesZeeliVaultValues({ ...app, vaultSelection: "SELECTED" })).toBe(false);
        expect(receivesZeeliVaultValues({ ...app, vaultSelection: "NONE" })).toBe(false);
        expect(receivesZeeliVaultValues({ ...app, appType: "POSTGRES" })).toBe(false);
    });

    it("lists the keys an App receives out of those Vault has", () => {
        const available = ["A", "B", "C"];
        expect(selectedZeeliVaultKeys(available, { vaultSelection: "ALL", vaultKeys: [] })).toEqual(available);
        expect(selectedZeeliVaultKeys(available, { vaultSelection: "SELECTED", vaultKeys: ["C", "X"] })).toEqual(["C"]);
        expect(selectedZeeliVaultKeys(available, { vaultSelection: "NONE", vaultKeys: ["A"] })).toEqual([]);
    });

    it("requires a key when selecting keys", () => {
        const parsed = zeeliVaultSelectionFormZodModel.safeParse({ vaultSelection: "SELECTED", vaultKeys: [] });
        expect(parsed.error?.issues[0]).toMatchObject({ path: ["vaultKeys"], message: "Select at least one key." });
        expect(zeeliVaultSelectionFormZodModel.safeParse({ vaultSelection: "NONE", vaultKeys: [] }).success).toBe(true);
        expect(zeeliVaultSelectionFormZodModel.safeParse({ vaultSelection: "SOME", vaultKeys: [] }).success).toBe(
            false,
        );
    });
});
