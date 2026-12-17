import { poolerHostname } from "@/server/apps/connection-pooler.utils";
import {
    appsByReferenceName,
    referenceVariables,
    resolveDeploymentVariables,
} from "@/server/deployments/deployment-variables.utils";
import { type NetPlanAlias, privateNamesOf } from "@/server/runtime/network-plan.utils";
import { ResourceNameUtils } from "@/shared/utils/resource-name.utils";

/** An App of one Environment as its connections are read. */
type ConnectionApp = {
    id: string;
    name: string;
    environmentId: string;
    /** What Fastploy delivers to its containers: its own variables, or for a preview its App's Preview variables. */
    variables: Record<string, string>;
};

/** `variables` is empty for a connection only a Stack's `depends_on` draws. */
export type AppConnection = { source: string; target: string; variables: string[] };

type Dependency = Pick<AppConnection, "source" | "target">;
type HostName = { appId: string; matches: (key: string, value: string) => boolean };

/** Variables whose whole value is a host, such as `DB_HOST=db`. */
const HOST_VARIABLE = /(?:HOST|HOSTNAME|SERVER|ADDR|ADDRESS)$/i;

/** What a URL's authority may hold before its host ends: a user name, a password, a port. */
const AUTHORITY = String.raw`[^\/?#@\s]*`;

/**
 * A generated name such as `svc-<appId>` names nothing else, so it counts anywhere in a value. A name a person chose
 * (the App's name, a Stack service name) counts only where a host goes: as a URL's host, after `//` and any `user@`,
 * before a port, or as the whole value of a host variable, so `ROLE=web`, `https://api.example.com`, the user name in
 * `postgres://postgres:pw@db` and the address `noreply@mail` reach no App called web, api, postgres or mail.
 */
function hostName(appId: string, name: string, generated: boolean): HostName {
    if (generated) return { appId, matches: (_key, value) => value.toLowerCase().includes(name) };
    const label = RegExp.escape(name);
    const urlHost = String.raw`\/\/(?:${AUTHORITY}@)?${label}(?![\w.-])(?!${AUTHORITY}@)`;
    const inValue = new RegExp(String.raw`${urlHost}|(?:^|[\s,;=("'])${label}:\d`, "i");
    return {
        appId,
        matches: (key, value) =>
            inValue.test(value) || (HOST_VARIABLE.test(key) && value.trim().toLowerCase() === name),
    };
}

/** The names the Environment's private DNS answers for each App, as `network-plan.utils.ts` gives them. */
function hostNamesOf(apps: ConnectionApp[], aliases: NetPlanAlias[]): HostName[] {
    const names = privateNamesOf(apps, aliases);
    return apps.flatMap(({ id }) => {
        const generated = [ResourceNameUtils.toPrivateDomain(id), poolerHostname(id)].map((name) => name.toLowerCase());
        const chosen = (names.get(id) ?? []).filter((name) => !generated.includes(name));
        return [
            ...generated.map((name) => hostName(id, name, true)),
            ...chosen.map((name) => hostName(id, name, false)),
        ];
    });
}

/**
 * The Apps each App of one Environment reaches, and the variables that reach each: a reference such as
 * `${{db.DATABASE_URL}}` (by the App's name or its reference name), or a private domain the value names once its
 * `${{environment.NAME}}` references read the Environment's shared variables. The canvas draws these lines and an
 * App's panel lists them under Connects to. Values from Zeeli Vault are not read: they stay in Zeeli Vault until a
 * Deployment reads them.
 */
export function getEnvironmentConnections(
    apps: ConnectionApp[],
    shared: Record<string, string>,
    aliases: NetPlanAlias[] = [],
    dependencies: Dependency[] = [],
): AppConnection[] {
    const byReference = appsByReferenceName(apps);
    const hosts = hostNamesOf(apps, aliases);
    const order = new Map(apps.map(({ id }, index) => [id, index]));
    const reached = new Map<string, Map<string, Set<string>>>();
    const add = (source: string, target: string | undefined, variable?: string) => {
        if (!target || target === source || !order.has(target)) return;
        const targets = reached.get(source) ?? new Map<string, Set<string>>();
        const variables = targets.get(target) ?? new Set<string>();
        if (variable) variables.add(variable);
        reached.set(source, targets.set(target, variables));
    };
    for (const app of apps) {
        const delivered = resolveDeploymentVariables({ app: app.variables, shared }).variables;
        for (const [key, value] of Object.entries(app.variables)) {
            for (const { service } of referenceVariables([value])) add(app.id, byReference.get(service)?.id, key);
            for (const host of hosts) if (host.matches(key, delivered[key] ?? "")) add(app.id, host.appId, key);
        }
    }
    for (const { source, target } of dependencies) add(source, target);
    return apps.flatMap(({ id: source }) =>
        [...(reached.get(source) ?? [])]
            .toSorted(([a], [b]) => (order.get(a) ?? 0) - (order.get(b) ?? 0))
            .map(([target, variables]) => ({ source, target, variables: [...variables].toSorted() })),
    );
}
