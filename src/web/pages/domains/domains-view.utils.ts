import type { AlertRow } from "@/shared/contracts/app/alerts";
import type { AppDomainRow, BuiltInDomainRow, DomainRow } from "@/shared/contracts/app/domains";
import { environmentLabel } from "@/shared/format/environment";
import { appPath } from "@/shared/utils/dashboard-paths.utils";

/** Where an App runs: its Project and Environment by name, and the Environment's Compute. */
export type Place = { project: string; environment: string; computeId: string };

/** Each Environment's place, by its ID, from the Projects the person may read. */
export function placesOf(
    projects: readonly {
        name: string;
        environments: readonly { id: string; name: string; computeId: string }[];
    }[],
): ReadonlyMap<string, Place> {
    return new Map(
        projects.flatMap((project) =>
            project.environments.map(
                (environment) =>
                    [
                        environment.id,
                        {
                            project: project.name,
                            environment: environmentLabel(environment.name),
                            computeId: environment.computeId,
                        },
                    ] as const,
            ),
        ),
    );
}

/** Every Compute: the list's Compute filter shows all of them. */
export const ALL_COMPUTES = "all";

export type DomainsFilter = { search: string; computeId: string };

/** Filtering pays off once the list no longer fits a screen or two. */
export function wantsFilters(domains: readonly DomainRow[], builtIn: readonly BuiltInDomainRow[]) {
    const appDomains = [...domains, ...builtIn].reduce((sum, entry) => sum + entry.appDomains.length, 0);
    return domains.length > 5 || appDomains > 40;
}

/**
 * A domain whose name matches keeps all its App domains; otherwise only the App domains whose address or App
 * matches stay, and a domain with none left goes. The Compute filter keeps a domain that serves every subdomain
 * there, and the App domains of Apps that run there.
 */
export function filterEntries<E extends { name: string; appDomains: AppDomainRow[] }>(
    entries: readonly E[],
    filter: DomainsFilter,
    places: ReadonlyMap<string, Place>,
    computeOf: (entry: E) => string | null,
): E[] {
    const query = filter.search.trim().toLowerCase();
    const onCompute = (appDomain: AppDomainRow) =>
        filter.computeId === ALL_COMPUTES || places.get(appDomain.app.environmentId)?.computeId === filter.computeId;
    return entries.flatMap((entry) => {
        const entryOnCompute = filter.computeId === ALL_COMPUTES || computeOf(entry) === filter.computeId;
        const nameMatches = !query || entry.name.toLowerCase().includes(query);
        const appDomains = entry.appDomains.filter(
            (appDomain) =>
                (entryOnCompute || onCompute(appDomain)) &&
                (nameMatches || `${appDomain.address} ${appDomain.app.name}`.toLowerCase().includes(query)),
        );
        if (!entryOnCompute && appDomains.length === 0) return [];
        if (!nameMatches && appDomains.length === 0) return [];
        return appDomains.length === entry.appDomains.length ? [entry] : [{ ...entry, appDomains }];
    });
}

/** An open certificate Alert, with the Domains entry it links to: a Domain's ID or a built-in domain's name. */
export type CertificateAlert = Pick<AlertRow, "id" | "kind" | "subjectName" | "detail">;

const CERTIFICATE_KINDS = new Set<AlertRow["kind"]>(["CERTIFICATE_EXPIRING", "CERTIFICATE_FAILED"]);

/** The open certificate Alerts by the entry they link to, so each shows on its domain. */
export function certificateAlertsByEntry(alerts: readonly AlertRow[]): ReadonlyMap<string, CertificateAlert[]> {
    const byEntry = new Map<string, CertificateAlert[]>();
    for (const alert of alerts) {
        if (alert.resolvedAt || !CERTIFICATE_KINDS.has(alert.kind)) continue;
        const entry = new URLSearchParams(alert.path.split("?")[1] ?? "").get("domain");
        if (!entry) continue;
        byEntry.set(entry, [...(byEntry.get(entry) ?? []), alert]);
    }
    return byEntry;
}

/** Where an App domain is set: its App's Networking settings. */
export const networkingPath = (app: AppDomainRow["app"]) =>
    appPath({ ...app, appId: app.id, tab: "settings", section: "networking" });
