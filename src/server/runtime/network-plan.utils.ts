import { createHash } from "node:crypto";
import type { AgentNetConfig } from "@/shared/agent-protocol/v1/net";
import { runsWorkloads } from "@/shared/model/server-info.model";
import { ResourceNameUtils } from "@/shared/utils/resource-name.utils";
import { poolerHostname } from "../apps/connection-pooler.utils";

type Isolation = AgentNetConfig["isolation"];
export type NetPlanRules = Omit<Isolation["apps"][number], "app" | "environment">;
type NetPlanExposure = { publicPort: number; protocol: string; port: number; keepClientAddress: boolean };
type NetPlanApp = {
    id: string;
    environmentId: string;
    /** The App's own name, which reaches it in its Environment unless a Stack alias took it. */
    name?: string;
    address: string;
    poolerAddress?: string | null;
    rules: NetPlanRules;
    exposures?: NetPlanExposure[];
};
type NetPlanMember = { appId: string; address: string; role: Isolation["members"][number]["role"] };
type NetPlanServer = { id: string; roles: string[]; meshAddress: string | null };
type NetPlanMoved = { workload: string; movedFrom: string; epoch: number };
export type NetPlanCompute = { hosts: string[]; registry: string[]; servers: NetPlanServer[]; moved: NetPlanMoved[] };
export type NetPlanAlias = { appId: string; name: string; createdAt: Date };
/** A WAL stream's Replica has the role BACKUP, which is no endpoint of the App's. */
export type NetPlanReplica = {
    appId: string;
    address: string | null;
    ready: boolean;
    /** Of a database alone (`databaseInRotation`). */
    servedSince?: Date | null;
    desiredState: string;
    role?: "APP" | "POOLER" | "BACKUP";
};

export type NetworkPlan = { revision: string; document: AgentNetConfig };

/** The Compute's private addresses: 10.43.0.1 to 10.43.255.254. */
const FIRST_PRIVATE = (10 << 24) | (43 << 16) | 1;
const LAST_PRIVATE = (10 << 24) | (43 << 16) | 0xfffe;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const toNumber = (address: string) => address.split(".").reduce((value, part) => value * 256 + Number(part), 0);
const toAddress = (value: number) => [24, 16, 8, 0].map((shift) => (value >>> shift) & 0xff).join(".");
const byAddress = (a: string, b: string) => toNumber(a) - toNumber(b);

export function freePrivateAddresses(taken: Iterable<string>, count: number): string[] {
    const held = new Set(taken);
    const free: string[] = [];
    for (let value = FIRST_PRIVATE; value <= LAST_PRIVATE && free.length < count; value++) {
        const address = toAddress(value);
        if (!held.has(address)) free.push(address);
    }
    return free;
}

/**
 * A Stack alias another App of the Environment holds already stays with that App, so the Stack applied first keeps it.
 * Each App's own name comes after every alias, so an App that left its Stack keeps the name its neighbours use (a
 * Compose service's App is named after the service) without taking one a Stack gave another App.
 */
export function privateNamesOf(
    apps: Pick<NetPlanApp, "id" | "environmentId" | "name" | "poolerAddress">[],
    aliases: NetPlanAlias[],
): Map<string, string[]> {
    const names = new Map(apps.map((app) => [app.id, [ResourceNameUtils.toPrivateDomain(app.id).toLowerCase()]]));
    const environmentOf = new Map(apps.map((app) => [app.id, app.environmentId]));
    const taken = new Set(apps.map((app) => `${app.environmentId}/${names.get(app.id)?.[0]}`));
    for (const app of apps) if (app.poolerAddress) taken.add(`${app.environmentId}/${poolerHostname(app.id)}`);
    const ordered = aliases.toSorted(
        (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.name.localeCompare(b.name),
    );
    for (const { appId, name } of ordered) {
        const environmentId = environmentOf.get(appId);
        const label = name.toLowerCase();
        const key = `${environmentId}/${label}`;
        if (!environmentId || !DNS_LABEL.test(label) || taken.has(key)) continue;
        taken.add(key);
        names.get(appId)?.push(label);
    }
    for (const app of apps) {
        const label = app.name?.toLowerCase() ?? "";
        const key = `${app.environmentId}/${label}`;
        if (!DNS_LABEL.test(label) || taken.has(key)) continue;
        taken.add(key);
        names.get(app.id)?.push(label);
    }
    return names;
}

/**
 * A database's one copy that answers its check too late, as on a busy Server, still serves: out of rotation, every
 * client would lose it. So while none of these Replicas is ready, those that were since they started stay.
 */
export function databaseInRotation<Replica extends { ready: boolean; servedSince?: Date | null }>(
    replicas: Replica[],
): Replica[] {
    const ready = replicas.filter((replica) => replica.ready);
    return ready.length > 0 ? ready : replicas.filter(({ servedSince }) => !!servedSince);
}

function endpointsOf(replicas: NetPlanReplica[]): Map<string, Set<string>> {
    const running = replicas.flatMap(({ address, ...replica }) =>
        address && replica.desiredState === "RUN" ? [{ ...replica, address }] : [],
    );
    const byWorkload = Map.groupBy(running, ({ appId, role = "APP" }) => `${role}/${appId}`);
    return new Map(
        [...byWorkload].map(([key, group]) => [key, new Set(databaseInRotation(group).map(({ address }) => address))]),
    );
}

/** A Replica meant to run comes before one being stopped, so a reused address goes to the newer container. */
function membersOf(apps: NetPlanApp[], replicas: NetPlanReplica[], members: NetPlanMember[]): Isolation["members"] {
    const environmentOf = new Map(apps.map((app) => [app.id, app.environmentId]));
    const seen = new Map<string, Isolation["members"][number]>();
    const candidates = [
        ...members,
        ...replicas
            .filter((replica) => replica.desiredState !== "STOP")
            .map(({ appId, address, role = "APP" }) => ({ appId, address, role })),
        ...replicas
            .filter((replica) => replica.desiredState === "STOP")
            .map(({ appId, address, role = "APP" }) => ({ appId, address, role })),
    ];
    for (const { appId, address, role } of candidates) {
        const environment = environmentOf.get(appId);
        if (!address || !environment || seen.has(address)) continue;
        seen.set(address, { address, app: appId, environment, role });
    }
    return [...seen.values()].toSorted((a, b) => byAddress(a.address, b.address));
}

/** Nothing crosses Environments. */
function rulesOf(apps: NetPlanApp[]): Isolation["apps"] {
    const environmentOf = new Map(apps.map((app) => [app.id, app.environmentId]));
    return apps
        .toSorted((a, b) => a.id.localeCompare(b.id))
        .map(({ id, environmentId, rules }) => ({
            app: id,
            environment: environmentId,
            ...rules,
            peers:
                rules.peers === null
                    ? null
                    : [...new Set(rules.peers)].filter((peer) => environmentOf.get(peer) === environmentId).toSorted(),
        }));
}

const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function leaseOf({ servers, moved }: NetPlanCompute): Pick<AgentNetConfig, "servers" | "moved"> {
    return {
        servers: servers
            .flatMap(({ id, roles, meshAddress }) =>
                runsWorkloads(roles) && meshAddress ? [{ server: id, address: meshAddress.split("/")[0] ?? "" }] : [],
            )
            .toSorted((a, b) => byId(a.server, b.server)),
        moved: moved
            .map(({ workload, movedFrom, epoch }) => ({ workload, from: movedFrom, epoch }))
            .toSorted((a, b) => byId(a.workload, b.workload)),
    };
}

function portsOf(apps: NetPlanApp[]): AgentNetConfig["ports"] {
    return apps
        .flatMap(({ address, exposures = [] }) =>
            exposures.map(({ publicPort, protocol, port, keepClientAddress }) => ({
                port: publicPort,
                protocol: protocol === "UDP" ? ("UDP" as const) : ("TCP" as const),
                address,
                target: port,
                keepClientAddress,
            })),
        )
        .toSorted((a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol));
}

/**
 * Ordered by address and ID, names and endpoints sorted, so the same state gives the same revision however often it is
 * made.
 */
export function networkPlan(
    apps: NetPlanApp[],
    aliases: NetPlanAlias[],
    replicas: NetPlanReplica[],
    compute: NetPlanCompute = { hosts: [], registry: [], servers: [], moved: [] },
    members: NetPlanMember[] = [],
): NetworkPlan {
    const names = privateNamesOf(apps, aliases);
    const endpoints = endpointsOf(replicas);
    const entries = apps.flatMap((app) => [
        {
            address: app.address,
            app: app.id,
            environment: app.environmentId,
            names: (names.get(app.id) ?? []).toSorted(),
            endpoints: [...(endpoints.get(`APP/${app.id}`) ?? [])].toSorted(byAddress),
        },
        ...(app.poolerAddress
            ? [
                  {
                      address: app.poolerAddress,
                      app: app.id,
                      environment: app.environmentId,
                      names: [poolerHostname(app.id).toLowerCase()],
                      endpoints: [...(endpoints.get(`POOLER/${app.id}`) ?? [])].toSorted(byAddress),
                  },
              ]
            : []),
    ]);
    const document: AgentNetConfig = {
        addresses: entries.toSorted((a, b) => byAddress(a.address, b.address)),
        isolation: {
            apps: rulesOf(apps),
            members: membersOf(apps, replicas, members),
            hosts: [...new Set(compute.hosts)].toSorted(byAddress),
            registry: [...new Set(compute.registry)].toSorted(),
        },
        ports: portsOf(apps),
        ...leaseOf(compute),
    };
    const hash = createHash("sha256").update(JSON.stringify(document)).digest("hex");
    return { revision: `sha256:${hash}`, document };
}
