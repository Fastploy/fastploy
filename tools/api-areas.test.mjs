import { describe, expect, it } from "vitest";
import { REGISTRIES, renderRegistry } from "./api-areas.mjs";

const [contracts, routes] = REGISTRIES;

describe("the /api/app registries", () => {
    it("spreads every area's contracts in the order of the areas' names, leaving out shared modules", () => {
        const rendered = renderRegistry(contracts, [
            { file: "operator-changes.ts", text: "export const operatorChangeContracts = {};" },
            { file: "operator.ts", text: "export const schema = 1;\nexport const operatorContracts = {};" },
            { file: "schemas.ts", text: "export const sharedSchema = 1;" },
            { file: "index.ts", text: "export { appContracts } from './areas.generated';" },
            { file: "areas.generated.ts", text: "export const appContracts = {};" },
        ]);
        expect(rendered).toContain(
            'import { operatorContracts } from "./operator";\nimport { operatorChangeContracts } from "./operator-changes";\n',
        );
        expect(rendered).toContain(
            "export const appContracts = {\n    ...operatorContracts,\n    ...operatorChangeContracts,\n};\n",
        );
        expect(rendered).not.toContain("schemas");
    });

    it("binds the routes in the same order as their contracts", () => {
        const rendered = renderRegistry(routes, [
            { file: "operator-changes.routes.ts", text: "export const operatorChangeRoutes = [];" },
            { file: "operator.routes.ts", text: "export const operatorRoutes = [];" },
            { file: "app-api-test.utils.ts", text: "export const helperRoutes = [];" },
        ]);
        expect(rendered).toContain('import { operatorRoutes } from "./operator.routes";\n');
        expect(rendered).toContain(
            "export const appRoutes: BoundRoute[] = [\n    ...operatorRoutes,\n    ...operatorChangeRoutes,\n];\n",
        );
        expect(rendered).not.toContain("helperRoutes");
    });

    it("refuses a routes file without exactly one export of its routes", () => {
        expect(() => renderRegistry(routes, [{ file: "alerts.routes.ts", text: "export const alerts = [];" }])).toThrow(
            "alerts.routes.ts must export one const ending in Routes, its area's entry; it has 0.",
        );
        expect(() =>
            renderRegistry(contracts, [
                { file: "alerts.ts", text: "export const alertContracts = {};\nexport const ruleContracts = {};" },
            ]),
        ).toThrow("alerts.ts must export one const ending in Contracts, its area's entry; it has 2.");
    });
});
