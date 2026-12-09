import type { ZeeliVaultCatalog } from "@/server/adapters/zeeli-vault.adapter";

export type VaultTarget = { projectId: string; projectName: string; environmentId: string; environmentName: string };

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * From the repository's `.zeeli-vault.json` project, else the one named like the Fastploy Project; then the environment
 * named like the Fastploy Environment or its slug (Production and `production`).
 */
export function matchVaultEnvironment(
    catalog: ZeeliVaultCatalog,
    fastploy: { vaultProjectId?: string; projectName: string; environmentName: string; environmentSlug: string },
): VaultTarget | { problem: string } {
    const project = fastploy.vaultProjectId
        ? catalog.projects.find(({ id }) => id === fastploy.vaultProjectId)
        : catalog.projects.find(({ name }) => same(name, fastploy.projectName));
    if (!project) return { problem: projectProblem(catalog, fastploy) };
    const environment = project.environments.find(
        ({ name }) => same(name, fastploy.environmentName) || same(name, fastploy.environmentSlug),
    );
    if (!environment)
        return {
            problem: `Vault project ${project.name} has no environment named ${fastploy.environmentName}. Choose one of: ${project.environments.map(({ name }) => name).join(", ") || "none yet"}.`,
        };
    return {
        projectId: project.id,
        projectName: project.name,
        environmentId: environment.id,
        environmentName: environment.name,
    };
}

function projectProblem(catalog: ZeeliVaultCatalog, fastploy: { vaultProjectId?: string; projectName: string }) {
    const reached = catalog.projects.map(({ name }) => name).join(", ") || "none";
    return fastploy.vaultProjectId
        ? `The repository's .zeeli-vault.json names a Vault project the installation does not reach. It reaches: ${reached}.`
        : `No Vault project the installation reaches is named ${fastploy.projectName}. It reaches: ${reached}.`;
}
