import type { UseFormReturn } from "react-hook-form";
import type { ContainerRegistryConnectionEditModel } from "@/shared/model/container-registry-connection-edit.model";

export type Provider = ContainerRegistryConnectionEditModel["provider"];

/** Where each known provider's registry lives and what a connection to it is called by default. */
const providerDefaults: Partial<Record<Provider, { name: string; registryHost: string }>> = {
    DOCKER_HUB: { name: "Docker Hub", registryHost: "docker.io" },
    GHCR: { name: "GitHub Container Registry", registryHost: "ghcr.io" },
    GITLAB: { name: "GitLab Registry", registryHost: "registry.gitlab.com" },
};

/**
 * Fills the name and host of a known provider, replacing only values the previous provider filled in or empty
 * ones, so nothing the person typed is lost. GHCR also takes the connected GitHub username.
 */
export function applyProviderDefaults(
    form: Pick<UseFormReturn<ContainerRegistryConnectionEditModel>, "getValues" | "setValue">,
    previous: Provider,
    next: Provider,
    githubUsername?: string,
) {
    for (const key of ["name", "registryHost"] as const) {
        const current = form.getValues(key)?.trim() ?? "";
        const replaceable = current === "" || current === providerDefaults[previous]?.[key];
        const value = providerDefaults[next]?.[key];
        if (replaceable) form.setValue(key, value ?? "", { shouldDirty: true });
    }
    if (next === "GHCR" && githubUsername && !form.getValues("username")?.trim()) {
        form.setValue("username", githubUsername, { shouldDirty: true });
    }
}
