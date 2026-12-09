import { appsByReferenceName, referenceVariables } from "@/server/deployments/deployment-variables.utils";
import { ResourceNameUtils } from "@/shared/utils/resource-name.utils";

/** Runs on the server: it reads values. */
export function getProjectNetworkDependencies(
    variablesByApp: Map<string, Record<string, string>>,
    apps: { id: string; name: string }[],
) {
    const targets = [...variablesByApp.keys()].map((id) => ({ id, hostname: ResourceNameUtils.toPrivateDomain(id) }));
    const appsByName = appsByReferenceName(apps);
    const edges = new Map<string, { source: string; target: string }>();
    const add = (source: string, target: string | undefined) => {
        if (target && target !== source) edges.set(`${source}:${target}`, { source, target });
    };
    for (const [sourceId, variables] of variablesByApp) {
        const values = Object.values(variables);
        const text = values.join("\n");
        for (const target of targets) if (text.includes(target.hostname)) add(sourceId, target.id);
        for (const { service } of referenceVariables(values)) add(sourceId, appsByName.get(service)?.id);
    }
    return [...edges.values()];
}

/** Such as `DATABASE_URL` for `${{db.DATABASE_URL}}`, or its Private Address names. */
export function getAppConnections(
    appId: string,
    variables: Record<string, string>,
    apps: { id: string; name: string }[],
): { appId: string; name: string; variables: string[] }[] {
    const others = apps.filter(({ id }) => id !== appId);
    const reached = new Map<string, Set<string>>();
    for (const [key, value] of Object.entries(variables)) {
        const edges = getProjectNetworkDependencies(
            new Map([[appId, { [key]: value }], ...others.map(({ id }) => [id, {}] as const)]),
            apps,
        );
        for (const { target } of edges) reached.set(target, (reached.get(target) ?? new Set()).add(key));
    }
    return others
        .filter(({ id }) => reached.has(id))
        .map(({ id, name }) => ({ appId: id, name, variables: [...(reached.get(id) ?? [])].sort() }));
}
