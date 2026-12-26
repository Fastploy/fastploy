import { createTestApp } from "@/__tests__/app-test.utils";
import { deploymentSealedBundle } from "./sealed-bundle.utils";

describe("deploymentSealedBundle", () => {
    const variablesOf = (appType: "MARIADB" | "MYSQL", variables: Record<string, string>) =>
        deploymentSealedBundle({ ...createTestApp({ appType }) }, variables).variables;

    it("asks MariaDB to move an earlier release's system tables to its own as it starts, unless its App says otherwise", () => {
        expect(variablesOf("MARIADB", { MARIADB_ROOT_PASSWORD: "secret" })).toEqual([
            { name: "MARIADB_AUTO_UPGRADE", value: "1" },
            { name: "MARIADB_ROOT_PASSWORD", value: "secret" },
        ]);
        expect(variablesOf("MARIADB", { MARIADB_AUTO_UPGRADE: "" })).toEqual([
            { name: "MARIADB_AUTO_UPGRADE", value: "" },
        ]);
    });

    it("gives every other App its own variables alone", () => {
        expect(variablesOf("MYSQL", { A: "1" })).toEqual([{ name: "A", value: "1" }]);
    });
});
