import type { PublicStackService, StackAnalysis, StackService } from "@/shared/model/stack.model";
import { appPath, environmentPath } from "@/shared/utils/dashboard-paths.utils";

/** Where an import lands: the canvas, with the first new App's settings open. */
export function importedAppsPath(projectId: string, environmentId: string, appIds: string[]) {
    const [firstApp] = appIds;
    return firstApp
        ? appPath({ projectId, environmentId, appId: firstApp, tab: "settings" })
        : environmentPath({ projectId, environmentId });
}

/** A service without a Compose port brings the port its container listens on; one with ports routes the first. */
export function publicService(service: StackService, port: string): PublicStackService {
    return service.ports.length ? { name: service.name } : { name: service.name, port: Number(port) };
}

/** Asks for the listening port of the first public service whose port is not a valid one. */
function missingPortMessage(services: PublicStackService[]) {
    const missing = services.find(
        ({ port }) => port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65_535),
    );
    return missing && `Enter the port ${missing.name} listens on, from 1 to 65535.`;
}

/**
 * The footer's single sentence: what happens on Import, or exactly what stands in its way. The
 * button is never disabled without saying why.
 */
export function importReadiness(input: {
    sourceYaml: string;
    checking: boolean;
    analysis: StackAnalysis | undefined;
    hasSource: boolean;
    publicServices: PublicStackService[];
}): { ready: boolean; message: string } {
    const { analysis } = input;
    if (!input.sourceYaml.trim()) return { ready: false, message: "Paste or upload a Compose file to start." };
    if (input.checking || !analysis) return { ready: false, message: "Checking the Compose file…" };
    const errors = analysis.issues.filter(({ severity }) => severity === "ERROR").length;
    if (errors > 0)
        return { ready: false, message: `Fix ${errors} ${errors === 1 ? "problem" : "problems"} above to import.` };
    if (!input.hasSource) return { ready: false, message: "Load the Compose file from GitHub to import it." };
    const missingPort = missingPortMessage(input.publicServices);
    if (missingPort) return { ready: false, message: missingPort };
    const apps = analysis.spec?.services.length ?? 0;
    return { ready: true, message: `${apps} ${apps === 1 ? "App" : "Apps"} ready to import.` };
}

/**
 * Ports, dependencies and storage in one line. A Compose `8080:80` publishes the container's 80 on
 * one machine's 8080; here the App listens on 80 and a public domain reaches it instead.
 */
export function serviceSummary(service: StackService) {
    const parts = service.ports.map(({ target, published }) =>
        published && published !== target
            ? `Listens on ${target} (Compose published it as ${published})`
            : `Listens on ${target}`,
    );
    if (service.dependsOn.length) parts.push(`Starts after ${service.dependsOn.join(", ")}`);
    if (service.volumes.length) {
        parts.push(`${service.volumes.length} ${service.volumes.length === 1 ? "Volume" : "Volumes"}`);
    }
    return parts.length ? parts.join(" · ") : "Background worker";
}
