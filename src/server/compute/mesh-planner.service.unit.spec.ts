import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { meshConfigZodModel } from "@/shared/agent-protocol/v1/work";
import {
    type AppliedDocument,
    FAILED_PATH_MS,
    type MeshDocument,
    type MeshObservation,
    type MeshPair,
    type MeshPath,
    type MeshServer,
    meshDocuments,
    PROBE_TIMEOUT_MS,
    planMesh,
    STEP_TIMEOUT_MS,
} from "./mesh-planner.service";

const NOW = new Date("2026-12-03T10:00:00Z");
const later = (ms: number) => new Date(NOW.getTime() + ms);

function server(name: string, octet: number, overrides: Partial<MeshServer> = {}): MeshServer {
    return {
        id: `id-${name}`,
        name,
        meshAddress: `10.192.37.${octet}/24`,
        // A WireGuard key's shape, as the Agent's compile test needs: 32 bytes in padded base64.
        publicKey: createHash("sha256").update(name).digest("base64"),
        reachability: "NAT",
        publicEndpoint: null,
        lan: [],
        containerSubnet: null,
        hubCapable: true,
        ...overrides,
    };
}

const publicServer = (name: string, octet: number, overrides: Partial<MeshServer> = {}) =>
    server(name, octet, {
        reachability: "PUBLIC",
        publicEndpoint: `198.51.100.${octet}:51820`,
        ...overrides,
    });

function pair(a: MeshServer, b: MeshServer, overrides: Partial<MeshPair> = {}): MeshPair {
    const [first, second] = a.id < b.id ? [a, b] : [b, a];
    return {
        serverAId: first.id,
        serverBId: second.id,
        path: "RELAY",
        step: null,
        target: null,
        stepStartedAt: null,
        stepServerId: null,
        pathSince: null,
        lanFailedUntil: null,
        lanFailures: 0,
        lanFailedAddresses: null,
        directFailedUntil: null,
        deadSince: null,
        ...overrides,
    };
}

type Plan = ReturnType<typeof planMesh>;
const pairOf = (plan: Plan, a: MeshServer, b: MeshServer) =>
    plan.pairs.find((p) => [p.serverAId, p.serverBId].sort().join() === [a.id, b.id].sort().join()) as MeshPair;
const peerIn = (plan: Plan, self: MeshServer, peer: MeshServer) =>
    plan.documents.get(self.id)?.payload.peers.find((entry) => entry.server === peer.name);

function plan(
    servers: MeshServer[],
    pairs: MeshPair[] = [],
    observations = new Map<string, MeshObservation>(),
    now = NOW,
) {
    return planMesh({ servers, pairs, observations, now });
}

const settledSince = { connectedSince: later(-3_600_000), appliedSince: later(-3_600_000) };

const applied = (payload: MeshDocument, at: Date, reverted: AppliedDocument["reverted"] = []): AppliedDocument => ({
    createdAt: at,
    payload,
    reverted,
});

describe("the path table", () => {
    const hub = publicServer("hub", 1);
    const lanA = server("lan-a", 2, { lan: ["192.168.1.10/24"] });
    const lanB = server("lan-b", 3, { lan: ["192.168.1.11/24"] });
    const other = server("other", 4, { lan: ["192.168.2.10/24"] });

    it.each<[string, MeshServer, MeshServer, MeshServer[], MeshPath]>([
        ["a PUBLIC side is DIRECT", hub, other, [], "DIRECT"],
        ["two PUBLIC Servers are DIRECT", hub, publicServer("edge", 9), [], "DIRECT"],
        ["two NAT Servers with a hub are HUB", lanA, other, [hub], "HUB"],
        ["two NAT Servers without a hub are RELAY", lanA, other, [], "RELAY"],
        ["a shared LAN starts on its base path, never LAN untried", lanA, lanB, [hub], "HUB"],
        [
            "PUBLIC without a known endpoint is not PUBLIC",
            server("half", 7, { reachability: "PUBLIC" }),
            other,
            [],
            "RELAY",
        ],
    ])("%s", (_name, a, b, others, expected) => {
        expect(pairOf(plan([a, b, ...others]), a, b).path).toBe(expected);
    });

    it("never routes a pair through one of its own sides once DIRECT failed", () => {
        const failed = pair(hub, other, { path: "DIRECT", directFailedUntil: later(FAILED_PATH_MS) });
        expect(pairOf(plan([hub, other], [failed]), hub, other).path).toBe("RELAY");
    });

    it("never uses one side of the pair as its hub, nor a hub without mesh.hub", () => {
        const noHub = publicServer("a-nohub", 5, { hubCapable: false });
        expect(pairOf(plan([lanA, other, noHub]), lanA, other).path).toBe("RELAY");
    });

    it("chooses the PUBLIC, hub-capable Server with the lowest name as the hub", () => {
        const second = publicServer("zeta", 8);
        const result = plan([second, hub, lanA, other]);
        expect(peerIn(result, lanA, other)?.via).toBe("hub");
    });

    it("tries LAN from DIRECT by an endpoint swap, from HUB by a probe", () => {
        const pubLan = publicServer("pub-lan", 6, { lan: ["192.168.1.12/24"] });
        const result = plan(
            [hub, lanA, lanB, pubLan],
            [pair(lanA, lanB, { path: "HUB" }), pair(lanA, pubLan, { path: "DIRECT" })],
        );
        const steps = [pairOf(result, lanA, lanB), pairOf(result, lanA, pubLan)].map((p) => p.step);
        expect(steps.filter(Boolean)).toHaveLength(1);
        const swap = plan([pubLan, lanB], [pair(pubLan, lanB, { path: "DIRECT" })]);
        expect(pairOf(swap, pubLan, lanB)).toMatchObject({ step: "SWAP", target: "LAN", stepStartedAt: NOW });
        const probe = plan([hub, lanA, lanB], [pair(lanA, lanB, { path: "HUB" })]);
        expect(pairOf(probe, lanA, lanB)).toMatchObject({ step: "PROBE", target: "LAN" });
    });

    it("keeps a failed LAN out of the table for an hour", () => {
        const failed = pair(lanA, lanB, {
            path: "HUB",
            lanFailedUntil: later(FAILED_PATH_MS),
            lanFailures: 1,
            lanFailedAddresses: "192.168.1.10|192.168.1.11",
        });
        expect(pairOf(plan([hub, lanA, lanB], [failed]), lanA, lanB).step).toBeNull();
        expect(pairOf(plan([hub, lanA, lanB], [failed], undefined, later(FAILED_PATH_MS + 1)), lanA, lanB).step).toBe(
            "PROBE",
        );
    });

    it("comes back to the hub through FORWARD when DIRECT goes away", () => {
        const wasPublic = server("was-public", 6);
        const result = plan([hub, wasPublic, other], [pair(wasPublic, other, { path: "DIRECT" })]);
        expect(pairOf(result, wasPublic, other)).toMatchObject({ step: "FORWARD", target: "HUB" });
        expect(result.documents.get(hub.id)?.payload.self.forward).toContainEqual({
            from: "10.192.37.6/32",
            to: "10.192.37.4/32",
        });
        expect(peerIn(result, other, wasPublic)?.path).toBe("DIRECT");
    });

    it("moves to RELAY at once and leaves Servers without peers there", () => {
        const result = plan([lanA, other], [pair(lanA, other, { path: "HUB" })]);
        expect(pairOf(result, lanA, other).path).toBe("RELAY");
        expect(peerIn(result, lanA, other)).toMatchObject({ path: "RELAY", endpoint: null, allowedIps: [] });
    });
});

describe("the steps", () => {
    const hub = publicServer("hub", 1);
    const a = server("lan-a", 2, { lan: ["192.168.1.10/24"] });
    const b = server("lan-b", 3, { lan: ["192.168.1.11/24"] });
    const servers = [hub, a, b];
    const probing = pair(a, b, { path: "HUB", step: "PROBE", target: "LAN", stepStartedAt: NOW });
    const moving = pair(a, b, { path: "HUB", step: "MOVE", target: "LAN", stepStartedAt: NOW });

    it("probes with each other added without addresses, kept alive, the hub still carrying them", () => {
        const result = plan(servers, [probing]);
        expect(peerIn(result, a, b)).toMatchObject({
            path: "HUB",
            via: "hub",
            endpoint: "192.168.1.11:51820",
            allowedIps: [],
            keepalive: 25,
        });
        expect(peerIn(result, a, hub)?.allowedIps).toEqual(["10.192.37.1/32", "10.192.37.3/32"]);
    });

    it("moves only once both sides report a handshake since the probe started", () => {
        // Reported a second after the probe started: a handshake 2 s old came before it, one of 0.5 s since.
        const shook = (age: number) =>
            new Map<string, MeshObservation>([
                [a.id, { ...settledSince, reportedAt: later(1000), handshakeAges: { "lan-b": age }, applied: [] }],
                [b.id, { ...settledSince, reportedAt: later(1000), handshakeAges: { "lan-a": age }, applied: [] }],
            ]);
        const before = plan(servers, [probing], shook(2), later(1000));
        expect(pairOf(before, a, b).step).toBe("PROBE");
        const after = plan(servers, [probing], shook(0.5), later(1000));
        expect(pairOf(after, a, b)).toMatchObject({ step: "MOVE", stepStartedAt: later(1000) });
    });

    it("fails a probe without handshakes after two minutes", () => {
        const result = plan(servers, [probing], undefined, later(PROBE_TIMEOUT_MS + 1));
        expect(pairOf(result, a, b)).toMatchObject({
            path: "HUB",
            step: null,
            lanFailures: 1,
            lanFailedUntil: later(PROBE_TIMEOUT_MS + 1 + FAILED_PATH_MS),
        });
    });

    it("moves the other's addresses off the hub peer as a 30 s trial, the hub still forwarding", () => {
        const result = plan(servers, [moving]);
        expect(peerIn(result, a, b)).toMatchObject({
            path: "LAN",
            via: "hub",
            revertAfter: 30,
            allowedIps: ["10.192.37.3/32"],
            endpoint: "192.168.1.11:51820",
        });
        expect(peerIn(result, a, hub)?.allowedIps).toEqual(["10.192.37.1/32"]);
        expect(result.documents.get(hub.id)?.payload.self.forward).toHaveLength(2);
    });

    function sideObservations(doc: (side: MeshServer) => MeshDocument, at: Date, reverted = false) {
        return new Map(
            [a, b].map((side) => [
                side.id,
                {
                    ...settledSince,
                    reportedAt: null,
                    handshakeAges: {},
                    applied: [
                        applied(
                            doc(side),
                            at,
                            reverted ? [{ server: side === a ? "lan-b" : "lan-a", path: "LAN" }] : [],
                        ),
                    ],
                },
            ]),
        );
    }

    it("finishes a move when both sides applied it unreverted, and the hub stops forwarding", () => {
        const docs = plan(servers, [moving]).documents;
        const observations = sideObservations((side) => docs.get(side.id)?.payload as MeshDocument, later(100));
        const result = plan(servers, [moving], observations, later(200));
        expect(pairOf(result, a, b)).toMatchObject({ path: "LAN", step: null });
        expect(result.documents.get(hub.id)?.payload.self.forward).toEqual([]);
        expect(peerIn(result, a, b)).toMatchObject({ path: "LAN", via: null, revertAfter: null });
    });

    it("does not finish a move one side applied before it started", () => {
        const docs = plan(servers, [moving]).documents;
        const observations = sideObservations((side) => docs.get(side.id)?.payload as MeshDocument, later(-1));
        expect(pairOf(plan(servers, [moving], observations, later(200)), a, b).step).toBe("MOVE");
    });

    it("fails a move either side reverted: back to the hub, LAN out for an hour", () => {
        const docs = plan(servers, [moving]).documents;
        const observations = sideObservations((side) => docs.get(side.id)?.payload as MeshDocument, later(100), true);
        const result = plan(servers, [moving], observations, later(200));
        expect(pairOf(result, a, b)).toMatchObject({
            path: "HUB",
            step: null,
            lanFailedUntil: later(200 + FAILED_PATH_MS),
        });
        expect(peerIn(result, a, b)).toMatchObject({ path: "HUB", endpoint: null, allowedIps: [] });
    });

    it("fails a step a side never applies after ten minutes", () => {
        expect(pairOf(plan(servers, [moving], undefined, later(STEP_TIMEOUT_MS + 1)), a, b).step).toBeNull();
    });

    it("swaps on the sides with an endpoint before and after, with the previous one to revert to", () => {
        const pubA = publicServer("pub-a", 5, { lan: ["10.0.0.5/24"] });
        const pubB = publicServer("pub-b", 6, { lan: ["10.0.0.6/24"] });
        const swapping = pair(pubA, pubB, {
            path: "DIRECT",
            step: "SWAP",
            target: "LAN",
            stepStartedAt: NOW,
            stepServerId: pubA.id,
        });
        const result = plan([pubA, pubB], [swapping]);
        expect(peerIn(result, pubA, pubB)).toMatchObject({
            path: "LAN",
            endpoint: "10.0.0.6:51820",
            previousEndpoint: "198.51.100.6:51820",
            revertAfter: 15,
            keepalive: 25,
        });
    });

    it("leaves a swap's side without an endpoint as it was, and finishes when the other applied it", () => {
        const pub = publicServer("pub", 5, { lan: ["10.0.0.5/24"] });
        const nat = server("nat", 6, { lan: ["10.0.0.6/24"] });
        const swapping = pair(pub, nat, {
            path: "DIRECT",
            step: "SWAP",
            target: "LAN",
            stepStartedAt: NOW,
            stepServerId: nat.id,
        });
        const result = plan([pub, nat], [swapping]);
        expect(peerIn(result, pub, nat)).toMatchObject({ path: "DIRECT", endpoint: null, revertAfter: null });
        expect(peerIn(result, nat, pub)).toMatchObject({ path: "LAN", previousEndpoint: "198.51.100.5:51820" });
        const observations = new Map([
            [
                nat.id,
                {
                    ...settledSince,
                    reportedAt: null,
                    handshakeAges: {},
                    applied: [applied(result.documents.get(nat.id)?.payload as MeshDocument, later(1))],
                },
            ],
        ]);
        expect(pairOf(plan([pub, nat], [swapping], observations, later(2)), pub, nat).path).toBe("LAN");
        const reverted = new Map([
            [
                nat.id,
                {
                    ...settledSince,
                    reportedAt: null,
                    handshakeAges: {},
                    applied: [
                        applied(result.documents.get(nat.id)?.payload as MeshDocument, later(1), [
                            { server: "pub", path: "LAN" },
                        ]),
                    ],
                },
            ],
        ]);
        expect(pairOf(plan([pub, nat], [swapping], reverted, later(2)), pub, nat)).toMatchObject({
            path: "DIRECT",
            lanFailures: 1,
            lanFailedUntil: later(2 + FAILED_PATH_MS),
        });
    });

    it("keeps DIRECT peers alive from both sides, the endpoint only on the NAT side", () => {
        const nat = server("nat", 6);
        const result = plan([hub, nat]);
        expect(peerIn(result, nat, hub)).toMatchObject({ endpoint: "198.51.100.1:51820", keepalive: 25 });
        expect(peerIn(result, hub, nat)).toMatchObject({ endpoint: null, keepalive: 25 });
    });
});

describe("a FORWARD back to the hub", () => {
    const hub = publicServer("hub", 1);
    const wasPublic = server("was-public", 6);
    const other = server("other", 4);
    const servers = [hub, wasPublic, other];
    const forwarding = pair(wasPublic, other, {
        path: "DIRECT",
        step: "FORWARD",
        target: "HUB",
        stepStartedAt: NOW,
        pathSince: later(-3_600_000),
    });

    function hubApplied(at: Date) {
        const document = plan(servers, [forwarding]).documents.get(hub.id)?.payload as MeshDocument;
        return new Map<string, MeshObservation>([
            [hub.id, { ...settledSince, reportedAt: null, handshakeAges: {}, applied: [applied(document, at)] }],
        ]);
    }

    const directAlive = (at: Date) =>
        new Map<string, MeshObservation>([
            [wasPublic.id, { ...settledSince, reportedAt: at, handshakeAges: { other: 5 }, applied: [] }],
            [other.id, { ...settledSince, reportedAt: at, handshakeAges: { "was-public": 5 }, applied: [] }],
        ]);

    it("moves the pair to the hub once the hub applied a document forwarding it", () => {
        const result = plan(servers, [forwarding], hubApplied(later(100)), later(200));
        expect(pairOf(result, wasPublic, other)).toMatchObject({ path: "HUB", step: null, pathSince: later(200) });
    });

    it("waits for the hub while the step is young, counting no document applied before the step started", () => {
        const result = plan(servers, [forwarding], hubApplied(later(-1)), later(200));
        expect(pairOf(result, wasPublic, other)).toMatchObject({ path: "DIRECT", step: "FORWARD", stepStartedAt: NOW });
    });

    it("keeps a working direct path when the hub never confirms, and forwards it again", () => {
        const at = later(STEP_TIMEOUT_MS + 1);
        const result = plan(servers, [forwarding], directAlive(at), at);
        expect(pairOf(result, wasPublic, other)).toMatchObject({ path: "DIRECT", step: "FORWARD", stepStartedAt: at });
    });

    it("moves a dead direct path to the hub regardless when the hub never confirms", () => {
        const at = later(STEP_TIMEOUT_MS + 1);
        expect(pairOf(plan(servers, [forwarding], undefined, at), wasPublic, other)).toMatchObject({
            path: "HUB",
            step: null,
            pathSince: at,
        });
    });

    it("without a hub to come back to, keeps a working path and lets a dead one fall back to RELAY", () => {
        const alone = [wasPublic, other];
        expect(pairOf(plan(alone, [forwarding], directAlive(later(200)), later(200)), wasPublic, other)).toMatchObject({
            path: "DIRECT",
            step: null,
        });
        expect(pairOf(plan(alone, [forwarding], undefined, later(200)), wasPublic, other)).toMatchObject({
            path: "RELAY",
            step: null,
        });
    });
});

describe("the container subnets", () => {
    const hub = publicServer("hub", 1, { containerSubnet: "10.42.0.0/23" });
    const a = server("lan-a", 2, { lan: ["192.168.1.10/24"], containerSubnet: "10.42.2.0/23" });
    const b = server("lan-b", 3, { lan: ["192.168.1.11/24"], containerSubnet: "10.42.4.0/23" });
    const pairs = [pair(a, b, { path: "HUB" }), pair(hub, a, { path: "DIRECT" }), pair(hub, b, { path: "DIRECT" })];

    it("names each Server's own subnet in its document", () => {
        const result = plan([hub, a, b], pairs);
        expect(result.documents.get(a.id)?.payload.self.containerSubnet).toBe("10.42.2.0/23");
        expect(result.documents.get(hub.id)?.payload.self.containerSubnet).toBe("10.42.0.0/23");
    });

    it("routes a peer's subnet to it, and through the hub every subnet the hub carries", () => {
        const result = plan([hub, a, b], pairs);
        expect(peerIn(result, hub, a)?.allowedIps).toEqual(["10.192.37.2/32", "10.42.2.0/23"]);
        expect(peerIn(result, a, hub)?.allowedIps).toEqual([
            "10.192.37.1/32",
            "10.42.0.0/23",
            "10.192.37.3/32",
            "10.42.4.0/23",
        ]);
        expect(peerIn(result, a, b)).toMatchObject({ path: "HUB", allowedIps: [] });
    });

    it("has the hub forward both Servers' addresses and subnets, both ways", () => {
        const forward = plan([hub, a, b], pairs).documents.get(hub.id)?.payload.self.forward ?? [];
        const ends = ["10.192.37.2/32", "10.42.2.0/23", "10.192.37.3/32", "10.42.4.0/23"];
        expect(forward).toHaveLength(8);
        for (const entry of forward) {
            expect(ends).toContain(entry.from);
            expect(ends).toContain(entry.to);
        }
        expect(forward).toContainEqual({ from: "10.42.2.0/23", to: "10.42.4.0/23" });
        expect(forward).toContainEqual({ from: "10.42.4.0/23", to: "10.42.2.0/23" });
    });

    it("moves the subnets off the hub with the addresses, and keeps them on a LAN pair", () => {
        const moving = pair(a, b, { path: "HUB", step: "MOVE", target: "LAN", stepStartedAt: NOW });
        const during = plan([hub, a, b], [moving, ...pairs.slice(1)], new Map(), NOW);
        expect(peerIn(during, a, b)?.allowedIps).toEqual(["10.192.37.3/32", "10.42.4.0/23"]);
        const onLan = plan([hub, a, b], [pair(a, b, { path: "LAN" }), ...pairs.slice(1)]);
        expect(peerIn(onLan, a, b)?.allowedIps).toEqual(["10.192.37.3/32", "10.42.4.0/23"]);
        expect(peerIn(onLan, a, hub)?.allowedIps).toEqual(["10.192.37.1/32", "10.42.0.0/23"]);
        expect(onLan.documents.get(hub.id)?.payload.self.forward).toEqual([]);
    });

    it("routes only the address of a Server without one yet", () => {
        const bare = { ...b, containerSubnet: null };
        const result = plan([hub, a, bare], pairs);
        expect(result.documents.get(bare.id)?.payload.self.containerSubnet).toBeNull();
        expect(peerIn(result, hub, bare)?.allowedIps).toEqual(["10.192.37.3/32"]);
        expect(result.documents.get(hub.id)?.payload.self.forward).toHaveLength(4);
    });

    it("gives the same document the same revision, and a new subnet a new one", () => {
        const first = plan([hub, a, b], pairs);
        const again = plan([hub, a, b], first.pairs);
        expect(again.documents.get(hub.id)?.revision).toBe(first.documents.get(hub.id)?.revision);
        expect(first.documents.get(hub.id)?.revision).toMatch(/^sha256:[0-9a-f]{64}$/);
        const moved = plan([hub, a, { ...b, containerSubnet: "10.42.6.0/23" }], first.pairs);
        expect(moved.documents.get(hub.id)?.revision).not.toBe(first.documents.get(hub.id)?.revision);
        expect(moved.documents.get(a.id)?.revision).not.toBe(first.documents.get(a.id)?.revision);
    });
});

/**
 * The Agent's integration test applies these in network namespaces (agent/internal/mesh/testdata/planned).
 * UPDATE_GOLDEN=1 rewrites them; then format them with Biome.
 */
describe("the T1 topology's documents", () => {
    const keys: Record<string, string> = {
        hub: "gPNPUw3rZgXu3nX2oFeTM0CFdvLxt3Apgc3nKMWuKS0=",
        lan1: "1YlaD098VlUL3+0gspbCY8UNhjr1Gx6tAMA4YszPZQo=",
        lan2: "dJO4NQC51KExCH9uupkb0hd+ZBSgLcX3WeWABkOyvgE=",
        natb: "a8We6Fk313rhXdAR6EmPaEAOFlHlk8zP7ZS0kMg4vm4=",
        sym: "wO9t5Wb7acDafz72iXQWyfPV6GDF+I/OJf47ZCSulDM=",
    };
    const nat = (name: string, octet: number, lan: string) =>
        server(name, octet, {
            publicKey: keys[name] as string,
            lan: [lan],
            containerSubnet: `10.42.${2 * (octet - 1)}.0/23`,
        });
    const hub = server("hub", 1, {
        publicKey: keys.hub as string,
        containerSubnet: "10.42.0.0/23",
        reachability: "PUBLIC",
        publicEndpoint: "198.51.100.1:51820",
    });
    const lan1 = nat("lan1", 2, "192.168.1.10/24");
    const lan2 = nat("lan2", 3, "192.168.1.11/24");
    const servers = [hub, lan1, lan2, nat("natb", 4, "192.168.2.10/24"), nat("sym", 5, "192.168.3.10/24")];
    const base = plan(servers).pairs;
    const withLan = (overrides: Partial<MeshPair>) =>
        base.map((p) =>
            p ===
            pairOf(
                { pairs: base, hub: { id: null, nextId: null, changeStartedAt: null }, documents: new Map() },
                lan1,
                lan2,
            )
                ? { ...p, ...overrides }
                : p,
        );
    const stages: Record<string, MeshPair[]> = {
        base,
        probe: withLan({ step: "PROBE", target: "LAN", stepStartedAt: NOW }),
        move: withLan({ step: "MOVE", target: "LAN", stepStartedAt: NOW }),
        lan: withLan({ path: "LAN" }),
    };
    const directory = path.join(process.cwd(), "agent/internal/mesh/testdata/planned");

    it("puts every hub pair on DIRECT and every NAT pair on HUB at first", () => {
        for (const p of base) {
            const involvesHub = p.serverAId === hub.id || p.serverBId === hub.id;
            expect(p.path).toBe(involvesHub ? "DIRECT" : "HUB");
        }
    });

    it.each(Object.keys(stages))("matches the %s stage's golden documents", (stage) => {
        const documents = meshDocuments(servers, stages[stage] as MeshPair[], NOW);
        for (const self of servers) {
            const planned = documents.get(self.id);
            expect(meshConfigZodModel.safeParse(planned?.payload).success).toBe(true);
            const file = path.join(directory, stage, `${self.name}.json`);
            if (process.env.UPDATE_GOLDEN === "1") {
                mkdirSync(path.dirname(file), { recursive: true });
                writeFileSync(file, `${JSON.stringify(planned, null, 4)}\n`);
            }
            expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(planned);
        }
    });

    it("stops the hub forwarding lan1 and lan2 once they are on LAN", () => {
        const forward = (pairs: MeshPair[]) => meshDocuments(servers, pairs, NOW).get(hub.id)?.payload.self.forward;
        const between = (entry: { from: string; to: string }) =>
            [entry.from, entry.to].sort().join() === "10.192.37.2/32,10.192.37.3/32";
        expect(forward(stages.move as MeshPair[])?.some(between)).toBe(true);
        expect(forward(stages.lan as MeshPair[])?.some(between)).toBe(false);
    });
});

describe("the review fixes", () => {
    const hub = publicServer("hub", 1);
    const fresh = (
        ages: Record<string, number | null>,
        reportedAt = NOW,
        since: Partial<Pick<MeshObservation, "connectedSince" | "appliedSince">> = {},
    ): MeshObservation => ({
        ...settledSince,
        ...since,
        reportedAt,
        handshakeAges: ages,
        applied: [],
    });
    const observe = (entries: [MeshServer, MeshObservation][]) =>
        new Map<string, MeshObservation>(entries.map(([side, observation]) => [side.id, observation]));
    const scenarios: Record<string, { servers: MeshServer[]; documents: Plan["documents"] }> = {};

    it("H1: keeps a DIRECT pair whose handshakes are fresh when it would drop to RELAY", () => {
        const wasPublic = server("was-public", 5);
        const nat = server("nat", 6);
        const direct = pair(wasPublic, nat, { path: "DIRECT" });
        const alive = observe([
            [wasPublic, fresh({ nat: 20 })],
            [nat, fresh({ "was-public": 20 })],
        ]);
        const kept = plan([wasPublic, nat], [direct], alive);
        expect(pairOf(kept, wasPublic, nat).path).toBe("DIRECT");
        expect(peerIn(kept, nat, wasPublic)).toMatchObject({ path: "DIRECT", allowedIps: ["10.192.37.5/32"] });
        scenarios["relay-kept-alive"] = { servers: [wasPublic, nat], documents: kept.documents };
        const stale = observe([
            [wasPublic, fresh({ nat: 400 })],
            [nat, fresh({ "was-public": 400 })],
        ]);
        expect(pairOf(plan([wasPublic, nat], [direct], stale), wasPublic, nat).path).toBe("RELAY");
    });

    it("H2: keeps the stored hub while it is PUBLIC, whatever its name", () => {
        const aHub = publicServer("a-hub", 2);
        const n1 = server("n1", 4);
        const n2 = server("n2", 5);
        const result = planMesh({
            servers: [aHub, hub, n1, n2],
            pairs: [pair(n1, n2, { path: "HUB" })],
            hub: { id: hub.id, nextId: null, changeStartedAt: null },
            observations: new Map(),
            now: NOW,
        });
        expect(peerIn(result, n1, n2)?.via).toBe("hub");
        expect(result.hub).toEqual({ id: hub.id, nextId: null, changeStartedAt: null });
    });

    it("H2: changes the hub forwarding first, then switches the pairs to it", () => {
        const next = publicServer("next", 2);
        const demoted = server("hub", 1);
        const n1 = server("n1", 4);
        const n2 = server("n2", 5);
        const servers = [next, demoted, n1, n2];
        const pairs = [
            pair(n1, n2, { path: "HUB" }),
            pair(demoted, n1, { path: "DIRECT" }),
            pair(demoted, n2, { path: "DIRECT" }),
        ];
        const stored = { id: demoted.id, nextId: null, changeStartedAt: null };
        const pending = planMesh({ servers, pairs, hub: stored, observations: new Map(), now: NOW });
        expect(pending.hub).toEqual({ id: demoted.id, nextId: next.id, changeStartedAt: NOW });
        expect(peerIn(pending, n1, n2)?.via).toBe("hub");
        expect(pending.documents.get(next.id)?.payload.self.forward).toContainEqual({
            from: "10.192.37.4/32",
            to: "10.192.37.5/32",
        });
        expect(pending.documents.get(demoted.id)?.payload.self.forward).toContainEqual({
            from: "10.192.37.4/32",
            to: "10.192.37.5/32",
        });
        scenarios["hub-change-pending"] = { servers, documents: pending.documents };
        const forwarded = observe([
            [
                next,
                {
                    ...fresh({}),
                    applied: [applied(pending.documents.get(next.id)?.payload as MeshDocument, later(1000))],
                },
            ],
        ]);
        const done = planMesh({
            servers,
            pairs: pending.pairs,
            hub: pending.hub,
            observations: forwarded,
            now: later(2000),
        });
        expect(done.hub).toEqual({ id: next.id, nextId: null, changeStartedAt: null });
        expect(peerIn(done, n1, n2)?.via).toBe("next");
        expect(peerIn(done, n1, next)?.allowedIps).toEqual(
            expect.arrayContaining(["10.192.37.2/32", "10.192.37.5/32"]),
        );
        expect(done.documents.get(demoted.id)?.payload.self.forward).toEqual([]);
        scenarios["hub-change-done"] = { servers, documents: done.documents };
    });

    it("H2: a hub that is gone (removed, revoked, fenced) is replaced at once", () => {
        const next = publicServer("next", 2);
        const n1 = server("n1", 4);
        const n2 = server("n2", 5);
        const result = planMesh({
            servers: [next, n1, n2],
            pairs: [pair(n1, n2, { path: "HUB" })],
            hub: { id: "id-gone", nextId: null, changeStartedAt: null },
            observations: new Map(),
            now: NOW,
        });
        expect(result.hub).toEqual({ id: next.id, nextId: null, changeStartedAt: null });
        expect(peerIn(result, n1, n2)?.via).toBe("next");
    });

    it("H2: never names a Server's own side as its hub", () => {
        const n1 = server("n1", 4);
        const result = planMesh({
            servers: [hub, n1],
            pairs: [pair(hub, n1, { path: "HUB" })],
            hub: { id: hub.id, nextId: null, changeStartedAt: null },
            observations: new Map(),
            now: NOW,
        });
        expect(pairOf(result, hub, n1).path).toBe("DIRECT");
        for (const document of result.documents.values()) {
            for (const peer of document.payload.peers) expect(peer.via === null || peer.via === "hub").toBe(true);
        }
        expect(peerIn(result, hub, n1)?.via).toBeNull();
    });

    it("H3: probes HUB to DIRECT with a probe peer on both sides, without an endpoint on the PUBLIC one", () => {
        const pub = publicServer("pub", 6);
        const nat = server("nat", 7);
        const result = plan([hub, pub, nat], [pair(pub, nat, { path: "HUB" })]);
        expect(pairOf(result, pub, nat)).toMatchObject({ step: "PROBE", target: "DIRECT" });
        expect(peerIn(result, pub, nat)).toMatchObject({ path: "HUB", probe: true, endpoint: null, allowedIps: [] });
        expect(peerIn(result, nat, pub)).toMatchObject({ probe: true, endpoint: "198.51.100.6:51820", keepalive: 25 });
        expect(peerIn(result, nat, hub)?.probe).toBe(false);
        scenarios["hub-to-direct-probe"] = { servers: [hub, pub, nat], documents: result.documents };
    });

    it("M1: swaps one carrier at a time", () => {
        const pubA = publicServer("pub-a", 5, { lan: ["10.0.0.5/24"] });
        const pubB = publicServer("pub-b", 6, { lan: ["10.0.0.6/24"] });
        const first = plan([pubA, pubB], [pair(pubA, pubB, { path: "DIRECT" })]);
        expect(pairOf(first, pubA, pubB)).toMatchObject({ step: "SWAP", stepServerId: pubA.id });
        expect(peerIn(first, pubA, pubB)).toMatchObject({ path: "LAN", revertAfter: 15 });
        expect(peerIn(first, pubB, pubA)).toMatchObject({ path: "DIRECT", revertAfter: null });
        scenarios["swap-first-carrier"] = { servers: [pubA, pubB], documents: first.documents };
        const swapped = observe([
            [
                pubA,
                { ...fresh({}), applied: [applied(first.documents.get(pubA.id)?.payload as MeshDocument, later(1))] },
            ],
        ]);
        const second = plan([pubA, pubB], first.pairs, swapped, later(2));
        expect(pairOf(second, pubA, pubB)).toMatchObject({
            step: "SWAP",
            stepServerId: pubB.id,
            stepStartedAt: later(2),
        });
        expect(peerIn(second, pubA, pubB)).toMatchObject({
            path: "LAN",
            endpoint: "10.0.0.6:51820",
            revertAfter: null,
        });
        expect(peerIn(second, pubB, pubA)).toMatchObject({ path: "LAN", revertAfter: 15 });
        scenarios["swap-second-carrier"] = { servers: [pubA, pubB], documents: second.documents };
    });

    it("M1: backs off repeated LAN failures until an address changes", () => {
        const a = server("lan-a", 2, { lan: ["192.168.1.10/24"] });
        const b = server("lan-b", 3, { lan: ["192.168.1.11/24"] });
        const moving = (failures: number) =>
            pair(a, b, {
                path: "HUB",
                step: "MOVE",
                target: "LAN",
                stepStartedAt: NOW,
                lanFailures: failures,
                lanFailedAddresses: failures > 0 ? "192.168.1.10|192.168.1.11" : null,
            });
        const reverted = (p: MeshPair) => {
            const docs = plan([hub, a, b], [p]).documents;
            return observe(
                [a, b].map((side) => [
                    side,
                    {
                        ...fresh({}),
                        applied: [
                            applied(docs.get(side.id)?.payload as MeshDocument, later(1), [
                                { server: side === a ? "lan-b" : "lan-a", path: "LAN" },
                            ]),
                        ],
                    },
                ]),
            );
        };
        const failOnce = (failures: number) =>
            pairOf(plan([hub, a, b], [moving(failures)], reverted(moving(failures)), later(2)), a, b);
        expect(failOnce(0)).toMatchObject({ lanFailures: 1, lanFailedUntil: later(2 + FAILED_PATH_MS) });
        expect(failOnce(1)).toMatchObject({ lanFailures: 2, lanFailedUntil: later(2 + 4 * FAILED_PATH_MS) });
        const third = failOnce(2);
        expect(third.lanFailures).toBe(3);
        const aWeekLater = later(7 * 24 * FAILED_PATH_MS);
        expect(pairOf(plan([hub, a, b], [third], undefined, aWeekLater), a, b).step).toBeNull();
        const moved = { ...b, lan: ["192.168.1.12/24"] };
        expect(pairOf(plan([hub, a, moved], [third], undefined, aWeekLater), a, moved).step).toBe("PROBE");
    });

    it("M2: falls back from a proven path both sides report dead", () => {
        const a = server("lan-a", 2, { lan: ["192.168.1.10/24"] });
        const b = server("lan-b", 3, { lan: ["192.168.1.11/24"] });
        const lan = pair(a, b, { path: "LAN" });
        const dead = observe([
            [a, fresh({ "lan-b": 400, hub: 10 })],
            [b, fresh({ "lan-a": null, hub: 10 })],
        ]);
        expect(pairOf(plan([hub, a, b], [lan], dead), a, b)).toMatchObject({ path: "LAN", deadSince: NOW });
        const confirm = observe([
            [a, fresh({ "lan-b": 460, hub: 10 }, later(61_000))],
            [b, fresh({ "lan-a": null, hub: 10 }, later(61_000))],
        ]);
        const result = plan([hub, a, b], [{ ...lan, deadSince: NOW }], confirm, later(61_000));
        expect(pairOf(result, a, b)).toMatchObject({ path: "HUB", lanFailures: 1, deadSince: null });
        expect(peerIn(result, a, b)?.via).toBe("hub");
        scenarios["stale-fallback"] = { servers: [hub, a, b], documents: result.documents };
        const quiet = observe([
            [a, fresh({ "lan-b": 400 })],
            [b, fresh({ "lan-a": 400 }, later(-10 * 60_000))],
        ]);
        expect(pairOf(plan([hub, a, b], [lan], quiet), a, b).path).toBe("LAN");
        expect(peerIn(plan([hub, a, b], [lan]), a, b)?.keepalive).toBe(25);
        expect(peerIn(plan([hub, a, b], [lan]), hub, a)?.keepalive).toBe(25);
    });

    it("M3: reads a probe's handshakes by their age in the report, not the Agent's clock", () => {
        const a = server("lan-a", 2, { lan: ["192.168.1.10/24"] });
        const b = server("lan-b", 3, { lan: ["192.168.1.11/24"] });
        const probing = pair(a, b, { path: "HUB", step: "PROBE", target: "LAN", stepStartedAt: NOW });
        const seen = (age: number) =>
            observe([
                [a, fresh({ "lan-b": age }, later(30_000))],
                [b, fresh({ "lan-a": age }, later(30_000))],
            ]);
        expect(pairOf(plan([hub, a, b], [probing], seen(10), later(31_000)), a, b).step).toBe("MOVE");
        expect(pairOf(plan([hub, a, b], [probing], seen(40), later(31_000)), a, b).step).toBe("PROBE");
    });

    it("M4: finishes a move whose hub is gone without a trial", () => {
        const a = server("lan-a", 2, { lan: ["192.168.1.10/24"] });
        const b = server("lan-b", 3, { lan: ["192.168.1.11/24"] });
        const moving = pair(a, b, { path: "HUB", step: "MOVE", target: "LAN", stepStartedAt: NOW });
        const result = plan([a, b], [moving]);
        expect(pairOf(result, a, b)).toMatchObject({ path: "LAN", step: null });
        for (const document of result.documents.values()) {
            for (const peer of document.payload.peers)
                expect(peer.revertAfter !== null && peer.via === null).toBe(false);
        }
        expect(peerIn(result, a, b)).toMatchObject({ path: "LAN", via: null, revertAfter: null });
        scenarios["hub-lost-move"] = { servers: [a, b], documents: result.documents };
    });

    it("H-new: keeps a DIRECT pair through a one-side reboot: a session younger than 3 minutes proves nothing", () => {
        const pub = publicServer("pub", 5);
        const nat = server("nat", 6);
        const direct = pair(pub, nat, { path: "DIRECT", pathSince: later(-3_600_000) });
        const rebooted = observe([
            [pub, fresh({ nat: 250 })],
            [nat, fresh({ pub: null }, NOW, { connectedSince: later(-60_000) })],
        ]);
        for (const at of [NOW, later(61_000)]) {
            const result = plan([pub, nat], [direct], rebooted, at);
            expect(pairOf(result, pub, nat)).toMatchObject({
                path: "DIRECT",
                deadSince: null,
                directFailedUntil: null,
            });
        }
        scenarios["reboot-kept-direct"] = {
            servers: [pub, nat],
            documents: plan([pub, nat], [direct], rebooted).documents,
        };
    });

    it("H-new: keeps a pair an Agent has not applied yet: a peer missing from its report is unknown, not dead", () => {
        const pub = publicServer("pub", 5);
        const nat = server("nat", 6);
        const direct = pair(pub, nat, { path: "DIRECT", pathSince: later(-3_600_000) });
        const busy = observe([
            [pub, fresh({ nat: 400 })],
            [nat, fresh({ hub: 10 })],
        ]);
        const noted = { ...direct, deadSince: later(-120_000) };
        expect(pairOf(plan([pub, nat], [direct], busy), pub, nat)).toMatchObject({ path: "DIRECT", deadSince: null });
        expect(pairOf(plan([pub, nat], [noted], busy), pub, nat).path).toBe("DIRECT");
        const justApplied = observe([
            [pub, fresh({ nat: 400 })],
            [nat, fresh({ pub: 400 }, NOW, { appliedSince: later(-30_000) })],
        ]);
        expect(pairOf(plan([pub, nat], [direct], justApplied), pub, nat)).toMatchObject({ deadSince: null });
    });

    it("H-new: never judges a path younger than the handshake window, and condemns a dead one a minute later", () => {
        const pub = publicServer("pub", 5);
        const nat = server("nat", 6);
        const dead = observe([
            [pub, fresh({ nat: 400 })],
            [nat, fresh({ pub: 400 })],
        ]);
        const young = pair(pub, nat, { path: "DIRECT", pathSince: later(-60_000) });
        expect(pairOf(plan([pub, nat], [young], dead), pub, nat)).toMatchObject({ path: "DIRECT", deadSince: null });
        const old = pair(pub, nat, { path: "DIRECT", pathSince: later(-3_600_000) });
        const first = pairOf(plan([pub, nat], [old], dead), pub, nat);
        expect(first).toMatchObject({ path: "DIRECT", deadSince: NOW });
        expect(pairOf(plan([pub, nat], [first], dead, later(30_000)), pub, nat).path).toBe("DIRECT");
        const confirmed = pairOf(plan([pub, nat], [first], dead, later(61_000)), pub, nat);
        expect(confirmed).toMatchObject({ path: "RELAY", deadSince: null });
        expect(confirmed.directFailedUntil).toEqual(later(61_000 + FAILED_PATH_MS));
        const alive = observe([
            [pub, fresh({ nat: 5 })],
            [nat, fresh({ pub: 5 })],
        ]);
        expect(pairOf(plan([pub, nat], [first], alive, later(61_000)), pub, nat)).toMatchObject({
            path: "DIRECT",
            deadSince: null,
        });
    });

    it("M-a: forgets LAN failures once LAN has carried the pair for an hour", () => {
        const a = server("lan-a", 2, { lan: ["192.168.1.10/24"] });
        const b = server("lan-b", 3, { lan: ["192.168.1.11/24"] });
        const failures = { lanFailures: 2, lanFailedAddresses: "192.168.1.10|192.168.1.11", lanFailedUntil: later(-1) };
        const alive = observe([
            [a, fresh({ "lan-b": 5 })],
            [b, fresh({ "lan-a": 5 })],
        ]);
        const proven = pair(a, b, { path: "LAN", pathSince: later(-FAILED_PATH_MS - 1), ...failures });
        expect(pairOf(plan([hub, a, b], [proven], alive), a, b)).toMatchObject({
            path: "LAN",
            lanFailures: 0,
            lanFailedAddresses: null,
            lanFailedUntil: null,
        });
        const recent = pair(a, b, { path: "LAN", pathSince: later(-60_000), ...failures });
        expect(pairOf(plan([hub, a, b], [recent], alive), a, b)).toMatchObject({ lanFailures: 2 });
    });

    it("M-c: a step that times out on a pair whose path still works keeps the path, unmarked", () => {
        const pubA = publicServer("pub-a", 5, { lan: ["10.0.0.5/24"] });
        const pubB = publicServer("pub-b", 6, { lan: ["10.0.0.6/24"] });
        const swapping = pair(pubA, pubB, {
            path: "DIRECT",
            pathSince: later(-3_600_000),
            step: "SWAP",
            target: "LAN",
            stepStartedAt: later(-STEP_TIMEOUT_MS - 1),
            stepServerId: pubA.id,
        });
        const alive = observe([
            [pubA, fresh({ "pub-b": 5 })],
            [pubB, fresh({ "pub-a": 5 })],
        ]);
        const kept = pairOf(plan([pubA, pubB], [swapping], alive), pubA, pubB);
        expect(kept).toMatchObject({ path: "DIRECT", lanFailures: 0, lanFailedUntil: null, directFailedUntil: null });
        expect(pairOf(plan([pubA, pubB], [swapping]), pubA, pubB).lanFailures).toBe(1);
        const a = server("lan-a", 2, { lan: ["192.168.1.10/24"] });
        const b = server("lan-b", 3, { lan: ["192.168.1.11/24"] });
        const moving = pair(a, b, {
            path: "HUB",
            pathSince: later(-3_600_000),
            step: "MOVE",
            target: "LAN",
            stepStartedAt: later(-STEP_TIMEOUT_MS - 1),
        });
        const viaHub = observe([
            [a, fresh({ hub: 5 })],
            [b, fresh({ hub: 5 })],
        ]);
        expect(pairOf(plan([hub, a, b], [moving], viaHub), a, b)).toMatchObject({ path: "HUB", lanFailures: 0 });
    });

    it("M-c: a hub handover the next hub never confirmed restarts toward another candidate, never settling on it", () => {
        const old = publicServer("hub", 1, { hubCapable: false });
        const next = publicServer("next", 2);
        const alt = publicServer("alt", 3);
        const n1 = server("n1", 4);
        const n2 = server("n2", 5);
        const pairs = [pair(n1, n2, { path: "HUB", pathSince: later(-3_600_000) })];
        const late = { id: old.id, nextId: next.id, changeStartedAt: later(-STEP_TIMEOUT_MS - 1) };
        const restarted = planMesh({
            servers: [old, next, alt, n1, n2],
            pairs,
            hub: late,
            observations: new Map(),
            now: NOW,
        });
        expect(restarted.hub).toEqual({ id: old.id, nextId: alt.id, changeStartedAt: NOW });
        scenarios["hub-handover-restarted"] = { servers: [old, next, alt, n1, n2], documents: restarted.documents };
        const again = planMesh({ servers: [old, next, n1, n2], pairs, hub: late, observations: new Map(), now: NOW });
        expect(again.hub).toEqual({ id: old.id, nextId: next.id, changeStartedAt: NOW });
    });

    it("M-c: prefers as the hub a Server that reports or holds a session", () => {
        const silent = publicServer("a-silent", 2);
        const heard = publicServer("b-heard", 3);
        const n1 = server("n1", 4);
        const n2 = server("n2", 5);
        const observations = observe([[heard, fresh({})]]);
        const result = planMesh({ servers: [silent, heard, n1, n2], pairs: [], observations, now: NOW });
        expect(result.hub.id).toBe(heard.id);
        const session = observe([[heard, { ...fresh({}, later(-3_600_000)), connectedSince: later(-60_000) }]]);
        expect(planMesh({ servers: [silent, heard, n1, n2], pairs: [], observations: session, now: NOW }).hub.id).toBe(
            heard.id,
        );
    });

    it("changes a hub its peers all report dead before the probe would demote it", () => {
        const alt = publicServer("alt", 2);
        const n1 = server("n1", 4);
        const n2 = server("n2", 5);
        const pairs = [pair(n1, n2, { path: "HUB", pathSince: later(-3_600_000) })];
        const deadHub = observe([
            [n1, fresh({ hub: 400, alt: 5 })],
            [n2, fresh({ hub: 400, alt: 5 })],
        ]);
        const stored = { id: hub.id, nextId: null, changeStartedAt: null };
        const result = planMesh({ servers: [hub, alt, n1, n2], pairs, hub: stored, observations: deadHub, now: NOW });
        expect(result.hub).toEqual({ id: hub.id, nextId: alt.id, changeStartedAt: NOW });
        const unknown = observe([
            [n1, fresh({ hub: 400 })],
            [n2, fresh({ alt: 5 })],
        ]);
        expect(
            planMesh({ servers: [hub, alt, n1, n2], pairs, hub: stored, observations: unknown, now: NOW }).hub,
        ).toEqual(stored);
    });

    it("renders documents with the hub the plan resolves, not a stored hub that left", () => {
        const hub2 = publicServer("hub2", 1);
        const a = server("n1", 4);
        const b = server("n2", 5);
        const documents = meshDocuments([hub2, a, b], [pair(a, b, { path: "HUB" })], NOW, {
            id: "id-gone",
            nextId: null,
            changeStartedAt: null,
        });
        const peer = documents.get(a.id)?.payload.peers.find((entry) => entry.server === "n2");
        expect(peer).toMatchObject({ path: "HUB", via: "hub2" });
    });

    it("keeps a hub change pending for pairs not stored yet, which stand on their base path through the hub", () => {
        const hub = publicServer("hub", 1, { hubCapable: false });
        const next = publicServer("next", 2);
        const a = server("n1", 4);
        const b = server("n2", 5);
        const documents = meshDocuments([hub, next, a, b], [], NOW, {
            id: hub.id,
            nextId: next.id,
            changeStartedAt: NOW,
        });
        const forwards = (server: MeshServer) =>
            documents
                .get(server.id)
                ?.payload.self.forward.some(
                    (entry) => entry.from === "10.192.37.4/32" && entry.to === "10.192.37.5/32",
                );
        const peer = documents.get(a.id)?.payload.peers.find((entry) => entry.server === "n2");
        expect(peer).toMatchObject({ path: "HUB", via: "hub" });
        expect(forwards(hub)).toBe(true);
        expect(forwards(next)).toBe(true);
    });

    it("writes each scenario's documents for the Agent's compile test", () => {
        const directory = path.join(process.cwd(), "agent/internal/mesh/testdata/planned/scenarios");
        expect(Object.keys(scenarios).sort()).toEqual([
            "hub-change-done",
            "hub-change-pending",
            "hub-handover-restarted",
            "hub-lost-move",
            "hub-to-direct-probe",
            "reboot-kept-direct",
            "relay-kept-alive",
            "stale-fallback",
            "swap-first-carrier",
            "swap-second-carrier",
        ]);
        for (const [name, { servers, documents }] of Object.entries(scenarios)) {
            for (const self of servers) {
                const planned = documents.get(self.id);
                expect(meshConfigZodModel.safeParse(planned?.payload).success).toBe(true);
                const file = path.join(directory, name, `${self.name}.json`);
                if (process.env.UPDATE_GOLDEN === "1") {
                    mkdirSync(path.dirname(file), { recursive: true });
                    writeFileSync(file, `${JSON.stringify(planned, null, 4)}\n`);
                }
                expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(planned);
            }
        }
    });
});
