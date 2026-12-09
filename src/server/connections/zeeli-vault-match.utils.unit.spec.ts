import type { ZeeliVaultCatalog } from "@/server/adapters/zeeli-vault.adapter";
import { matchVaultEnvironment } from "./zeeli-vault-match.utils";

const projects: ZeeliVaultCatalog["projects"] = [
    {
        id: "p1",
        name: "Shop",
        environments: [
            { id: "e1", name: "Production" },
            { id: "e2", name: "Staging" },
        ],
    },
    { id: "p2", name: "Blog", environments: [] },
];

function catalog(list: ZeeliVaultCatalog["projects"] = projects): ZeeliVaultCatalog {
    return { organization: { id: "vorg", name: "Acme" }, selection: "all", projects: list };
}

describe("matchVaultEnvironment", () => {
    it("matches the project named by .zeeli-vault.json's id, over the Fastploy Project's name", () => {
        const target = matchVaultEnvironment(catalog(), {
            vaultProjectId: "p2",
            projectName: "Shop",
            environmentName: "Production",
            environmentSlug: "production",
        });
        // p2 (Blog) has no Production environment, proving the id won over the name match on p1.
        expect(target).toEqual({
            problem: "Vault project Blog has no environment named Production. Choose one of: none yet.",
        });
    });

    it("matches the project named like the Fastploy Project, case-insensitively, without an id", () => {
        const target = matchVaultEnvironment(catalog(), {
            projectName: "  shop ",
            environmentName: "Production",
            environmentSlug: "production",
        });
        expect(target).toEqual({
            projectId: "p1",
            projectName: "Shop",
            environmentId: "e1",
            environmentName: "Production",
        });
    });

    it("matches the environment by name, or by the Fastploy Environment's slug when the name differs", () => {
        expect(
            matchVaultEnvironment(catalog(), {
                projectName: "Shop",
                environmentName: "Staging",
                environmentSlug: "staging",
            }),
        ).toMatchObject({ environmentId: "e2" });
        expect(
            matchVaultEnvironment(catalog(), {
                projectName: "Shop",
                environmentName: "Prod",
                environmentSlug: "production",
            }),
        ).toMatchObject({ environmentId: "e1" });
    });

    it("reports no Vault project reached, naming what it does reach and whether the id came from the file", () => {
        expect(
            matchVaultEnvironment(catalog(), { projectName: "Nope", environmentName: "x", environmentSlug: "x" }),
        ).toEqual({ problem: "No Vault project the installation reaches is named Nope. It reaches: Shop, Blog." });
        expect(
            matchVaultEnvironment(catalog(), {
                vaultProjectId: "missing",
                projectName: "Shop",
                environmentName: "x",
                environmentSlug: "x",
            }),
        ).toEqual({
            problem:
                "The repository's .zeeli-vault.json names a Vault project the installation does not reach. It reaches: Shop, Blog.",
        });
        expect(
            matchVaultEnvironment(catalog([]), { projectName: "Nope", environmentName: "x", environmentSlug: "x" }),
        ).toEqual({ problem: "No Vault project the installation reaches is named Nope. It reaches: none." });
    });

    it("reports no matching environment, listing the project's names or 'none yet'", () => {
        expect(
            matchVaultEnvironment(catalog(), { projectName: "Shop", environmentName: "QA", environmentSlug: "qa" }),
        ).toEqual({ problem: "Vault project Shop has no environment named QA. Choose one of: Production, Staging." });
        expect(
            matchVaultEnvironment(catalog(), {
                projectName: "Blog",
                environmentName: "Production",
                environmentSlug: "production",
            }),
        ).toEqual({ problem: "Vault project Blog has no environment named Production. Choose one of: none yet." });
    });
});
