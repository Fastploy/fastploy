const mocks = vi.hoisted(() => ({
    computeOf: vi.fn(),
    registryServer: vi.fn(),
    building: vi.fn(),
    copying: vi.fn(),
    collected: vi.fn(),
    desiredStateFor: vi.fn(),
    recordResultFor: vi.fn(),
    operationFor: vi.fn(),
    recordOperationFor: vi.fn(),
    restartingFor: vi.fn(),
    removalPendingFor: vi.fn(),
    recordRemovalFor: vi.fn(),
    taskFor: vi.fn(),
    leaseTaskFor: vi.fn(),
    completeTaskFor: vi.fn(),
    refuseTask: vi.fn(),
    updatePendingFor: vi.fn(),
    recordUpdate: vi.fn(),
    readSignedRelease: vi.fn(),
    desiredBundle: vi.fn(),
    bundlePayload: vi.fn(),
    recordBundle: vi.fn(),
    meshDesiredFor: vi.fn(),
    recordMeshApplied: vi.fn(),
    proxyDesiredFor: vi.fn(),
    recordProxyApplied: vi.fn(),
    workloadsDesiredFor: vi.fn(),
    recordWorkloadsApplied: vi.fn(),
    netDesiredFor: vi.fn(),
    recordNetApplied: vi.fn(),
    storageDesiredFor: vi.fn(),
    recordStorageApplied: vi.fn(),
    roundOf: vi.fn(),
    probesOf: vi.fn(),
    volumeWorkFor: vi.fn(),
    recordVolume: vi.fn(),
    restoreHeld: vi.fn(),
    installsBundle: vi.fn(),
    proxyUpgradeFor: vi.fn(),
    runtimeCheckFor: vi.fn(),
    recordRuntimeCheck: vi.fn(),
}));
vi.mock("./maintenance.service", () => ({
    default: { installsBundle: mocks.installsBundle, proxyUpgradeFor: mocks.proxyUpgradeFor },
}));
vi.mock("./server-agent-update.service", () => ({
    default: { pendingFor: mocks.updatePendingFor, record: mocks.recordUpdate },
}));
vi.mock("./server-bundle.service", () => ({
    default: {
        desired: mocks.desiredBundle,
        payload: mocks.bundlePayload,
        recordInstalled: mocks.recordBundle,
    },
}));
vi.mock("../platform/platform-artifact.service", () => ({
    default: { readSignedRelease: mocks.readSignedRelease },
}));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            computeNode: { findUnique: mocks.roundOf },
            serverReachabilityProbe: { findMany: mocks.probesOf },
            compute: { findUniqueOrThrow: mocks.computeOf },
        },
    },
}));
vi.mock("./compute-registry.service", () => ({
    default: {
        server: mocks.registryServer,
        building: mocks.building,
        copying: mocks.copying,
        collected: mocks.collected,
    },
}));
vi.mock("./server-mesh.service", () => ({
    default: { desiredFor: mocks.meshDesiredFor, recordApplied: mocks.recordMeshApplied },
}));
vi.mock("../runtime/proxy-config.service", () => ({
    default: { desiredFor: mocks.proxyDesiredFor, recordApplied: mocks.recordProxyApplied },
}));
vi.mock("../runtime/net-config.service", () => ({
    default: { desiredFor: mocks.netDesiredFor, recordApplied: mocks.recordNetApplied },
}));
vi.mock("../backups/volume-work.service", () => ({
    default: { workFor: mocks.volumeWorkFor, recordResult: mocks.recordVolume },
}));
vi.mock("../runtime/control-plane-restore.service", () => ({ default: { held: mocks.restoreHeld } }));
vi.mock("../runtime/workload-desired.service", () => ({
    default: { desiredFor: mocks.workloadsDesiredFor, recordApplied: mocks.recordWorkloadsApplied },
}));
vi.mock("./compute-credentials.service", () => ({
    default: { desiredFor: mocks.storageDesiredFor, recordApplied: mocks.recordStorageApplied },
}));
vi.mock("./security-policy.service", () => ({
    default: { desiredStateFor: mocks.desiredStateFor, recordResultFor: mocks.recordResultFor },
}));
vi.mock("./system-update.service", () => ({
    default: {
        operationFor: mocks.operationFor,
        recordOperationFor: mocks.recordOperationFor,
        restartingFor: mocks.restartingFor,
        runtimeCheckFor: mocks.runtimeCheckFor,
        recordRuntimeCheck: mocks.recordRuntimeCheck,
    },
}));
vi.mock("./server-access.service", () => ({
    default: { pendingFor: mocks.removalPendingFor, recordRemovalFor: mocks.recordRemovalFor },
    KEY_REMOVAL_WAIT_MS: 15 * 60_000,
}));
vi.mock("./compute-decommission.service", () => ({
    default: {
        taskFor: mocks.taskFor,
        leaseTaskFor: mocks.leaseTaskFor,
        completeTaskFor: mocks.completeTaskFor,
        refuseTask: mocks.refuseTask,
    },
    MAX_CLEANUP_ATTEMPTS: 5,
    CleanupTaskMovedOnError: class extends Error {},
}));

import { createHash } from "node:crypto";
import { AGENT_WORK_KINDS, agentWorkZodModel } from "@/shared/agent-protocol/v1";
import buildQueueService from "../builds/build-queue.service";
import taskService from "../runtime/task.service";
import {
    AGENT_WORK_SOURCES,
    type PendingContext,
    pendingContext,
    sourceOf,
    type WorkOutcome,
    type WorkServer,
} from "./agent-work-sources";

const NOW = new Date("2026-12-01T10:00:00Z");
const server: WorkServer = {
    id: "4b7c2a10-8d3e-4f6a-9b21-5c0d7e8f9a12",
    computeId: "compute-1",
    name: "home-vm-2",
    capabilities: ["security.report", "security.keyRemoval"],
    securityAppliedRevision: null,
    meshAppliedRevision: null,
    proxyAppliedRevision: null,
    storageAppliedRevision: null,
    workloadsAppliedRevision: null,
    netAppliedRevision: null,
    sealingPublicKey: null,
    roles: ["general", "ingress"],
    entranceAddress: null,
    entranceLeftAt: null,
    securityCheckRequestedAt: null,
    securityReport: null,
    bundleVersion: null,
    bundleSha256: null,
};
/** Its reads are not kept from one test to the next. */
const context: PendingContext = {
    now: NOW,
    unfinished: [],
    capable: () => true,
    held: () => mocks.restoreHeld(server.computeId),
    tasks: async () => ({ runs: [], cancels: [] }),
    builds: async () => ({ runs: [], cancels: [] }),
};
const succeeded: WorkOutcome = { state: "SUCCEEDED", output: null, error: null, data: null };
const failed = (error: string | null): WorkOutcome => ({ state: "FAILED", output: null, error, data: null });

const desired = {
    revision: "r2",
    lockdown: "STANDARD",
    trustedInterfaces: [],
    rules: [{ protocol: "tcp", portStart: 80, portEnd: 80, source: "" }],
    automaticUpdates: true,
    blocking: { addresses: [], countries: [], countryRangesHash: "", exempt: [] },
};

function asProtocolItem(candidate: { kind: string; revision: string | null; payload: unknown; deadline: Date }) {
    return agentWorkZodModel.parse({
        id: "0a1b2c3d-0011-4000-8000-000000000011",
        kind: candidate.kind,
        revision: candidate.revision,
        payload: candidate.payload,
        deadline: candidate.deadline.toISOString(),
    });
}

describe("the sources of protocol 1's work", () => {
    beforeEach(() => vi.resetAllMocks());

    it("cover the kinds of work the Agents run, the builds, the update, the Server bundle, the runtime check, the mesh, the proxy, the workloads and the network, and only them", () => {
        const kinds = AGENT_WORK_SOURCES.flatMap((source) => source.kinds).sort();
        expect(kinds).toEqual([
            "build.cancel",
            "build.run",
            "bundle.apply",
            "cleanup",
            "mesh.config",
            "mesh.probe",
            "net.config",
            "proxy.config",
            "proxy.upgrade",
            "reboot",
            "registry.gc",
            "runtime.check",
            "security.desired",
            "security.keyRemoval",
            "security.operation",
            "security.report",
            "storage.credentials",
            "task.cancel",
            "task.run",
            "update",
            "volume.clone",
            "volume.create",
            "volume.delete",
            "volume.quarantine",
            "volume.resize",
            "volume.return",
            "volume.snapshot",
            "volume.snapshotDelete",
            "volumes.copy",
            "workloads.desired",
        ]);
        for (const kind of kinds) expect(AGENT_WORK_KINDS).toHaveProperty([kind]);
    });

    describe("security.desired", () => {
        const source = sourceOf("security.desired");

        it("makes one document per revision the Server has not applied, blocking nothing as null", async () => {
            mocks.desiredStateFor.mockResolvedValue(desired);
            const [item] = (await source?.pending(server, context)) ?? [];
            expect(item).toEqual({
                kind: "security.desired",
                source: "r2",
                revision: "r2",
                payload: {
                    lockdown: "STANDARD",
                    trustedInterfaces: [],
                    rules: desired.rules,
                    automaticUpdates: true,
                    blocking: null,
                },
                deadline: new Date(NOW.getTime() + 7 * 24 * 3_600_000),
            });
            expect(item && asProtocolItem(item).kind).toBe("security.desired");
            expect(await source?.pending({ ...server, securityAppliedRevision: "r2" }, context)).toEqual([]);
            mocks.desiredStateFor.mockResolvedValue(undefined);
            expect(await source?.pending(server, context)).toEqual([]);
        });

        it("sends what is blocked", async () => {
            const blocking = {
                addresses: ["198.51.100.0/24"],
                countries: ["DE"],
                countryRangesHash: "a".repeat(64),
                exempt: [],
            };
            mocks.desiredStateFor.mockResolvedValue({ ...desired, blocking });
            const [item] = (await source?.pending(server, context)) ?? [];
            expect(item?.payload).toMatchObject({ blocking });
        });

        it("records the revision applied, a failure with its reason, and only the revision for one the state left", async () => {
            const made = { kind: "security.desired", source: "r2", revision: "r2", payload: {} };
            mocks.desiredStateFor.mockResolvedValue(desired);
            await source?.record(server, made, { ...succeeded, data: { sshPasswordKept: true } });
            expect(mocks.recordResultFor).toHaveBeenLastCalledWith(server.id, {
                revision: "r2",
                error: undefined,
                sshPasswordKept: true,
            });
            await source?.record(server, made, failed("nft failed"));
            expect(mocks.recordResultFor).toHaveBeenLastCalledWith(server.id, {
                revision: "r2",
                error: "nft failed",
                sshPasswordKept: undefined,
            });
            await source?.record(server, made, failed(null));
            expect(mocks.recordResultFor).toHaveBeenLastCalledWith(server.id, {
                revision: "r2",
                error: "The lockdown could not be applied.",
                sshPasswordKept: undefined,
            });
            // The Server holds r2 while the state is r3: r2 is recorded, so r3 goes out, and r3 is not marked applied.
            mocks.desiredStateFor.mockResolvedValue({ ...desired, revision: "r3" });
            await source?.record(server, made, succeeded);
            expect(mocks.recordResultFor).toHaveBeenLastCalledWith(server.id, { revision: "r2" });
            await source?.record(server, made, failed("nft failed"));
            await source?.record(server, made, { ...succeeded, state: "RESTARTING" });
            expect(mocks.recordResultFor).toHaveBeenCalledTimes(4);
        });
    });

    describe("mesh.config", () => {
        const source = sourceOf("mesh.config");
        const planned = {
            revision: "sha256:5c1f9e0d2b7a4c3e8f6a1d9b0e2c7f4a3b8d6e1c9f0a2b5d7e4c1a8f3b6d9e0c",
            payload: {
                self: { address: "10.192.37.4/24", listenPort: 51820, containerSubnet: null, forward: [] },
                peers: [],
            },
        };

        it("sends the Server's document until it applied that revision", async () => {
            mocks.meshDesiredFor.mockResolvedValue(planned);
            const [candidate] = (await source?.pending(server, context)) ?? [];
            expect(candidate && asProtocolItem(candidate)).toMatchObject({
                kind: "mesh.config",
                revision: planned.revision,
            });
            expect(candidate?.source).toBe(planned.revision);
            const applied = { ...server, meshAppliedRevision: planned.revision };
            expect(await source?.pending(applied, context)).toEqual([]);
        });

        it("sends nothing to a Server outside the mesh or whose Agent does not run it", async () => {
            mocks.meshDesiredFor.mockResolvedValue(null);
            expect(await source?.pending(server, context)).toEqual([]);
            mocks.meshDesiredFor.mockResolvedValue(planned);
            const incapable = { ...context, capable: (kind: string) => kind !== "mesh.config" };
            expect(await source?.pending(server, incapable)).toEqual([]);
        });

        it("records a final result for the planner, a SUCCEEDED one as applied", async () => {
            const item = { kind: "mesh.config", source: planned.revision, revision: planned.revision, payload: {} };
            const log = vi.spyOn(console, "warn").mockImplementation(() => undefined);
            onTestFinished(() => log.mockRestore());
            await source?.record(server, item, succeeded);
            expect(mocks.recordMeshApplied).toHaveBeenCalledWith(server.id, planned.revision, true);
            await source?.record(server, item, failed("wg0 is missing"));
            expect(mocks.recordMeshApplied).toHaveBeenLastCalledWith(server.id, planned.revision, false);
            await source?.record(server, item, { ...succeeded, state: "RESTARTING" });
            expect(mocks.recordMeshApplied).toHaveBeenCalledTimes(2);
        });
    });

    describe("proxy.config", () => {
        const source = sourceOf("proxy.config");
        const chain = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
        const planned = {
            revision: "sha256:9d4b2f7c1e8a3d6b0f5c2e9a7d1b4c8e3f6a0d2b5c9e1f4a7d3b6c0e8f2a5d1b",
            payload: () => ({
                cloudflareRanges: ["173.245.48.0/20"],
                defaultCertificate: "0a1b2c3d-0031-4000-8000-000000000031",
                certificates: [
                    {
                        id: "0a1b2c3d-0031-4000-8000-000000000031",
                        chain,
                        sealedKey: "YWdlLWVuY3J5cHRpb24ub3JnL3YxCi0+IFgyNTUxOSBzZWFsZWQ=",
                    },
                ],
                blocking: { countries: [], addresses: [] },
                drainSeconds: 30,
                routes: [],
                tcpRoutes: [],
            }),
            fingerprints: ["f"],
        };

        it("sends the Server's document until it applied that revision, to an Agent that runs the proxy", async () => {
            mocks.proxyDesiredFor.mockResolvedValue(planned);
            const [candidate] = (await source?.pending(server, context)) ?? [];
            expect(candidate && asProtocolItem(candidate)).toMatchObject({
                kind: "proxy.config",
                revision: planned.revision,
            });
            expect(mocks.proxyDesiredFor).toHaveBeenCalledWith(server, NOW);
            expect(await source?.pending({ ...server, proxyAppliedRevision: planned.revision }, context)).toEqual([]);
            const incapable = { ...context, capable: (kind: string) => kind !== "proxy.config" };
            expect(await source?.pending(server, incapable)).toEqual([]);
            mocks.proxyDesiredFor.mockResolvedValue(undefined);
            expect(await source?.pending(server, context)).toEqual([]);
        });

        it("records a SUCCEEDED result with the certificates the Server now serves, and nothing else", async () => {
            const item = {
                kind: "proxy.config",
                source: planned.revision,
                revision: planned.revision,
                payload: planned.payload(),
            };
            const log = vi.spyOn(console, "warn").mockImplementation(() => undefined);
            onTestFinished(() => log.mockRestore());
            await source?.record(server, item, failed("fastploy-proxy refused it"));
            await source?.record(server, item, { ...succeeded, state: "RESTARTING" });
            expect(mocks.recordProxyApplied).not.toHaveBeenCalled();
            await source?.record(server, item, succeeded);
            expect(mocks.recordProxyApplied).toHaveBeenCalledWith(server.id, planned.revision, [
                createHash("sha256").update(chain).digest("hex"),
            ]);
        });
    });

    describe("volume images", () => {
        const source = AGENT_WORK_SOURCES.find((each) => each.kinds.includes("volume.create"));

        it("makes none while the Compute is held after a restore of the control plane", async () => {
            mocks.volumeWorkFor.mockResolvedValue([
                { kind: "volume.delete", source: "delete:h2", payload: { volume: "h2" } },
            ]);
            mocks.restoreHeld.mockResolvedValue(true);
            expect(await source?.pending(server, context)).toEqual([]);
            expect(mocks.volumeWorkFor).not.toHaveBeenCalled();
        });

        it("makes each volume operation the Server's Volumes want, a new image with the Agent's defaults", async () => {
            mocks.volumeWorkFor.mockResolvedValue([
                { kind: "volume.create", source: "create:h1", payload: { volume: "h1", sizeBytes: 314_572_800 } },
                { kind: "volume.delete", source: "delete:h2", payload: { volume: "h2" } },
                {
                    kind: "volume.clone",
                    source: "clone:h3",
                    payload: { volume: "h3", snapshot: "h1.s-1", sizeBytes: 314_572_800 },
                },
                { kind: "volume.snapshot", source: "snapshot:h1.s-2", payload: { volume: "h1", snapshot: "h1.s-2" } },
                { kind: "volume.snapshotDelete", source: "snapshot-delete:h1.s-1", payload: { snapshot: "h1.s-1" } },
            ]);
            const candidates = (await source?.pending(server, context)) ?? [];
            expect(mocks.volumeWorkFor).toHaveBeenCalledWith(server.id);
            expect(
                candidates.map(({ kind, source, revision, payload }) => ({ kind, source, revision, payload })),
            ).toEqual([
                {
                    kind: "volume.create",
                    source: "create:h1",
                    revision: null,
                    payload: { volume: "h1", sizeBytes: 314_572_800, owner: null, extentSizeHintBytes: null },
                },
                { kind: "volume.delete", source: "delete:h2", revision: null, payload: { volume: "h2" } },
                {
                    kind: "volume.clone",
                    source: "clone:h3",
                    revision: null,
                    payload: { volume: "h3", snapshot: "h1.s-1", sizeBytes: 314_572_800 },
                },
                {
                    kind: "volume.snapshot",
                    source: "snapshot:h1.s-2",
                    revision: null,
                    payload: { volume: "h1", snapshot: "h1.s-2" },
                },
                {
                    kind: "volume.snapshotDelete",
                    source: "snapshot-delete:h1.s-1",
                    revision: null,
                    payload: { snapshot: "h1.s-1" },
                },
            ]);
            for (const candidate of candidates) expect(() => asProtocolItem(candidate)).not.toThrow();
        });

        it("tells the Volume a final result only", async () => {
            const item = { kind: "volume.create", source: "create:h1", revision: null, payload: { volume: "h1" } };
            await source?.record(server, item, { ...succeeded, state: "RESTARTING" });
            expect(mocks.recordVolume).not.toHaveBeenCalled();
            await source?.record(server, item, succeeded);
            expect(mocks.recordVolume).toHaveBeenCalledWith(server.id, item, succeeded);
        });
    });

    describe("workloads.desired", () => {
        const source = sourceOf("workloads.desired");
        const replica = { id: "r-1" } as never;
        const plan = (revision: string, document: object, isEmpty = false) => ({
            revision,
            empty: isEmpty,
            document: vi.fn(() => document),
        });
        const planned = plan("sha256:abc", { replicas: [replica], ownership: [], cronJobs: [] });
        const empty = plan("sha256:empty", { replicas: [], ownership: [], cronJobs: [] }, true);
        const owning = plan("sha256:owns", { replicas: [], ownership: [{ workload: "cron:j", epoch: 1 }] });

        it("sends the Server's document until it applied that revision, to an Agent that runs workloads", async () => {
            mocks.workloadsDesiredFor.mockResolvedValue(planned);
            const [candidate] = (await source?.pending(server, context)) ?? [];
            expect(candidate).toMatchObject({
                kind: "workloads.desired",
                source: planned.revision,
                revision: planned.revision,
                payload: planned.document(),
            });
            expect(mocks.workloadsDesiredFor).toHaveBeenCalledWith(server.id);
            planned.document.mockClear();
            expect(await source?.pending({ ...server, workloadsAppliedRevision: planned.revision }, context)).toEqual(
                [],
            );
            expect(planned.document).not.toHaveBeenCalled();
            const incapable = { ...context, capable: (kind: string) => kind !== "workloads.desired" };
            expect(await source?.pending(server, incapable)).toEqual([]);
        });

        it("sends no empty document to a Server that never held a Replica, and one to a Server that did", async () => {
            mocks.workloadsDesiredFor.mockResolvedValue(empty);
            expect(await source?.pending(server, context)).toEqual([]);
            const [candidate] =
                (await source?.pending({ ...server, workloadsAppliedRevision: planned.revision }, context)) ?? [];
            expect(candidate).toMatchObject({ revision: empty.revision, payload: { replicas: [] } });
        });

        it("sends a document that only owns a fenceable workload", async () => {
            mocks.workloadsDesiredFor.mockResolvedValue(owning);
            const [candidate] = (await source?.pending(server, context)) ?? [];
            expect(candidate).toMatchObject({ revision: owning.revision, payload: owning.document() });
        });

        it("sends none while the Compute is held after a restore of the control plane", async () => {
            mocks.workloadsDesiredFor.mockResolvedValue(planned);
            mocks.restoreHeld.mockResolvedValue(true);
            expect(await source?.pending(server, context)).toEqual([]);
            expect(mocks.restoreHeld).toHaveBeenCalledWith(server.computeId);
            expect(mocks.workloadsDesiredFor).not.toHaveBeenCalled();
        });

        it("records an applied document's revision, and nothing for one that failed or is still running", async () => {
            const item = {
                kind: "workloads.desired",
                source: planned.revision,
                revision: planned.revision,
                payload: {},
            };
            const log = vi.spyOn(console, "warn").mockImplementation(() => undefined);
            onTestFinished(() => log.mockRestore());
            await source?.record(server, item, { ...succeeded, state: "RESTARTING" });
            expect(mocks.recordWorkloadsApplied).not.toHaveBeenCalled();
            await source?.record(server, item, failed("the image is not named by its digest"));
            expect(log).toHaveBeenCalledWith(expect.stringContaining("the image is not named by its digest"));
            expect(mocks.recordWorkloadsApplied).not.toHaveBeenCalled();
            await source?.record(server, item, succeeded);
            expect(mocks.recordWorkloadsApplied).toHaveBeenCalledExactlyOnceWith(server.id, planned.revision);
        });
    });

    describe("net.config", () => {
        const source = sourceOf("net.config");
        const address = { address: "10.43.0.1", app: "web", environment: "prod", names: ["web"], endpoints: [] };
        const lease = { servers: [{ server: "a", address: "10.192.37.1" }], moved: [] };
        const isolation = { apps: [], members: [], hosts: [], registry: [] };
        const planned = { revision: "sha256:net", document: { addresses: [address], isolation, ports: [], ...lease } };
        const empty = { revision: "sha256:none", document: { addresses: [], isolation, ports: [], ...lease } };
        const two = { server: "b", address: "10.192.37.2" };
        const moved = { workload: "cron:j", from: "a", epoch: 2 };

        it("sends none while the Compute is held after a restore of the control plane", async () => {
            mocks.netDesiredFor.mockResolvedValue(planned);
            mocks.restoreHeld.mockResolvedValue(true);
            expect(await source?.pending(server, context)).toEqual([]);
            expect(mocks.netDesiredFor).not.toHaveBeenCalled();
        });

        it("sends the Compute's document until the Server applied that revision, to an Agent that runs it", async () => {
            mocks.netDesiredFor.mockResolvedValue(planned);
            const [candidate] = (await source?.pending(server, context)) ?? [];
            expect(candidate).toMatchObject({
                kind: "net.config",
                source: planned.revision,
                revision: planned.revision,
                payload: planned.document,
            });
            expect(mocks.netDesiredFor).toHaveBeenCalledWith(server.computeId);
            expect(await source?.pending({ ...server, netAppliedRevision: planned.revision }, context)).toEqual([]);
            const incapable = { ...context, capable: (kind: string) => kind !== "net.config" };
            expect(await source?.pending(server, incapable)).toEqual([]);
            mocks.netDesiredFor.mockResolvedValue(empty);
            expect(await source?.pending(server, context)).toEqual([]);
            const [again] = (await source?.pending({ ...server, netAppliedRevision: planned.revision }, context)) ?? [];
            expect(again).toMatchObject({ revision: empty.revision, payload: { addresses: [] } });
        });

        it("sends a document without addresses once the Compute has a takeover set or a moved workload", async () => {
            const takeover = {
                revision: "sha256:two",
                document: { addresses: [], servers: [...lease.servers, two], moved: [] },
            };
            mocks.netDesiredFor.mockResolvedValue(takeover);
            expect(await source?.pending(server, context)).toMatchObject([{ revision: takeover.revision }]);
            const movedAway = { revision: "sha256:moved", document: { ...empty.document, moved: [moved] } };
            mocks.netDesiredFor.mockResolvedValue(movedAway);
            expect(await source?.pending(server, context)).toMatchObject([{ revision: movedAway.revision }]);
        });

        it("records an applied document's revision and takeover set, and nothing for one that failed", async () => {
            const payload = { ...planned.document, servers: [...lease.servers, two] };
            const item = { kind: "net.config", source: planned.revision, revision: planned.revision, payload };
            const log = vi.spyOn(console, "warn").mockImplementation(() => undefined);
            onTestFinished(() => log.mockRestore());
            await source?.record(server, item, { ...succeeded, state: "RESTARTING" });
            expect(mocks.recordNetApplied).not.toHaveBeenCalled();
            await source?.record(server, item, failed("the name Web is not a DNS label"));
            expect(log).toHaveBeenCalledWith(expect.stringContaining("not a DNS label"));
            expect(mocks.recordNetApplied).not.toHaveBeenCalled();
            await source?.record(server, item, succeeded);
            expect(mocks.recordNetApplied).toHaveBeenCalledExactlyOnceWith(server.id, planned.revision, payload);
        });
    });

    describe("storage.credentials", () => {
        const source = sourceOf("storage.credentials");
        const credential = {
            id: "6a1d2e3f-4b5c-4d6e-9f70-8b9c0d1e2f3a",
            consumer: "REGISTRY",
            subject: "registry",
            bucket: "fastploy-backups",
            endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
            region: "auto",
            pathStyle: true,
            prefix: "organizations/org/computes/compute/registry/",
            expiresAt: "2026-12-10T12:00:00.000Z",
            sealedKey: "YWdlLWVuY3J5cHRpb24ub3JnL3YxCi0+IFgyNTUxOSBzZWFsZWQ=",
        };
        const planned = { revision: "sha256:storage", document: { registry: null, credentials: [credential] } };
        const empty = { revision: "sha256:none", document: { registry: null, credentials: [] } };

        it("sends the Server's credentials until it applied that revision, to an Agent that keeps them", async () => {
            mocks.storageDesiredFor.mockResolvedValue(planned);
            const [candidate] = (await source?.pending(server, context)) ?? [];
            expect(candidate).toMatchObject({
                kind: "storage.credentials",
                source: planned.revision,
                revision: planned.revision,
                payload: planned.document,
            });
            expect(mocks.storageDesiredFor).toHaveBeenCalledWith(server);
            expect(await source?.pending({ ...server, storageAppliedRevision: planned.revision }, context)).toEqual([]);
            const incapable = { ...context, capable: (kind: string) => kind !== "storage.credentials" };
            expect(await source?.pending(server, incapable)).toEqual([]);
            mocks.storageDesiredFor.mockResolvedValue(undefined);
            expect(await source?.pending(server, context)).toEqual([]);
            mocks.storageDesiredFor.mockResolvedValue(empty);
            expect(await source?.pending(server, context)).toEqual([]);
            const [again] =
                (await source?.pending({ ...server, storageAppliedRevision: planned.revision }, context)) ?? [];
            expect(again).toMatchObject({ revision: empty.revision, payload: { credentials: [] } });
        });

        it("records an applied revision with the expiry of each credential the Server now holds", async () => {
            const item = {
                kind: "storage.credentials",
                source: planned.revision,
                revision: planned.revision,
                payload: planned.document,
            };
            const log = vi.spyOn(console, "warn").mockImplementation(() => undefined);
            onTestFinished(() => log.mockRestore());
            await source?.record(server, item, { ...succeeded, state: "RESTARTING" });
            await source?.record(server, item, failed("credential cannot be opened with this Server's key"));
            expect(log).toHaveBeenCalledWith(expect.stringContaining("cannot be opened"));
            expect(mocks.recordStorageApplied).not.toHaveBeenCalled();
            await source?.record(server, item, succeeded);
            expect(mocks.recordStorageApplied).toHaveBeenCalledWith(server.id, planned.revision, [credential]);
        });
    });

    describe("registry.gc", () => {
        const source = sourceOf("registry.gc");
        const requested = new Date("2026-12-08T09:37:00Z");

        beforeEach(() => {
            mocks.computeOf.mockResolvedValue({ registryCollectRequestedAt: requested });
            mocks.registryServer.mockResolvedValue({ id: server.id, gatewayUrl: null });
            mocks.building.mockResolvedValue(false);
            mocks.copying.mockResolvedValue(false);
        });

        it("asks the registry's Server to collect once per request, with the time it may take", async () => {
            const [item, ...rest] = (await source?.pending(server, context)) ?? [];
            expect(rest).toEqual([]);
            expect(item).toEqual({
                kind: "registry.gc",
                source: `gc:${requested.toISOString()}`,
                revision: null,
                payload: { timeoutSeconds: 480 },
                deadline: new Date(NOW.getTime() + 30 * 60_000),
            });
            expect(mocks.computeOf).toHaveBeenCalledWith({
                where: { id: "compute-1" },
                select: { registryCollectRequestedAt: true },
            });
        });

        it("asks nothing while a build or copy runs, of another Server, of an Agent without the registry, or unasked", async () => {
            mocks.building.mockResolvedValueOnce(true);
            expect(await source?.pending(server, context)).toEqual([]);
            mocks.copying.mockResolvedValueOnce(true);
            expect(await source?.pending(server, context)).toEqual([]);
            mocks.registryServer.mockResolvedValueOnce({ id: "another-server", gatewayUrl: null });
            expect(await source?.pending(server, context)).toEqual([]);
            const incapable = { ...context, capable: (kind: string) => kind !== "registry.gc" };
            expect(await source?.pending(server, incapable)).toEqual([]);
            mocks.computeOf.mockResolvedValueOnce({ registryCollectRequestedAt: null });
            expect(await source?.pending(server, context)).toEqual([]);
        });

        it("clears the request on its end, whatever it was, and logs a failure", async () => {
            const log = vi.spyOn(console, "warn").mockImplementation(() => undefined);
            onTestFinished(() => log.mockRestore());
            const item = { kind: "registry.gc", source: "gc:x", revision: null, payload: { timeoutSeconds: 480 } };
            await source?.record(server, item, { ...succeeded, state: "RESTARTING" });
            expect(mocks.collected).not.toHaveBeenCalled();
            await source?.record(server, item, failed("The registry's collection did not finish within 8m0s."));
            expect(log).toHaveBeenCalledWith(expect.stringContaining("did not finish within 8m0s"));
            await source?.record(server, item, succeeded);
            expect(mocks.collected.mock.calls).toEqual([["compute-1"], ["compute-1"]]);
        });
    });

    describe("mesh.probe", () => {
        const source = sourceOf("mesh.probe");
        const round = new Date("2026-12-01T09:59:30Z");

        it("tells the Agent the open round's nonces, one item per round", async () => {
            mocks.roundOf.mockResolvedValue({ reachabilityRoundAt: round });
            mocks.probesOf.mockResolvedValue([{ nonce: "q8Zt3vN1xR5bL0wK7mJ2cA" }]);
            const [item, ...rest] = (await source?.pending(server, context)) ?? [];
            expect(rest).toEqual([]);
            expect(item).toEqual({
                kind: "mesh.probe",
                source: `round:${round.toISOString()}`,
                revision: null,
                payload: { nonces: ["q8Zt3vN1xR5bL0wK7mJ2cA"] },
                deadline: new Date(round.getTime() + 2 * 60_000),
            });
            asProtocolItem(item as NonNullable<typeof item>);
            expect(mocks.probesOf).toHaveBeenCalledWith(
                expect.objectContaining({ where: { serverId: server.id, sentAt: round } }),
            );
        });

        it("makes nothing without an open round, or for an Agent that does not run the mesh", async () => {
            mocks.roundOf.mockResolvedValue({ reachabilityRoundAt: null });
            expect(await source?.pending(server, context)).toEqual([]);
            mocks.roundOf.mockResolvedValue({ reachabilityRoundAt: round });
            mocks.probesOf.mockResolvedValue([{ nonce: "q8Zt3vN1xR5bL0wK7mJ2cA" }]);
            expect(await source?.pending(server, { ...context, capable: () => false })).toEqual([]);
        });
    });

    describe("security.report", () => {
        const source = sourceOf("security.report");
        const requested = new Date("2026-12-01T09:00:00Z");

        it("asks for a report while the last one is older than the request", async () => {
            const asked = { ...server, securityCheckRequestedAt: requested };
            const [item] = (await source?.pending(asked, context)) ?? [];
            expect(item).toEqual({
                kind: "security.report",
                source: requested.toISOString(),
                revision: null,
                payload: {},
                deadline: new Date(requested.getTime() + 24 * 3_600_000),
            });
            expect(item && asProtocolItem(item).kind).toBe("security.report");
            const older = { ...asked, securityReport: { collectedAt: new Date("2026-12-01T08:00:00Z") } };
            expect(await source?.pending(older, context)).toHaveLength(1);
            const newer = { ...asked, securityReport: { collectedAt: requested } };
            expect(await source?.pending(newer, context)).toEqual([]);
            expect(await source?.pending(server, context)).toEqual([]);
        });

        it("only logs a report that could not be sent", async () => {
            const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
            onTestFinished(() => warn.mockRestore());
            await source?.record(
                server,
                { kind: "security.report", source: "x", revision: null, payload: {} },
                failed("no systemd"),
            );
            await source?.record(
                server,
                { kind: "security.report", source: "x", revision: null, payload: {} },
                succeeded,
            );
            expect(warn).toHaveBeenCalledExactlyOnceWith(
                "[Agent work] Server home-vm-2 sent no security report: no systemd",
            );
        });
    });

    describe("security.operation and reboot", () => {
        const source = sourceOf("security.operation");

        it("makes each phase of the Server's update step its own item", async () => {
            mocks.operationFor.mockResolvedValueOnce({ id: "step-1", action: "UPDATE_SECURITY" });
            mocks.operationFor.mockResolvedValueOnce({
                id: "step-1",
                action: "SET_BOOT_KERNEL",
                kernel: "7.0.0-44-generic",
            });
            mocks.operationFor.mockResolvedValueOnce({
                id: "step-1",
                action: "RESTART",
                kernel: "7.0.0-44-generic",
                fallbackKernel: "7.0.0-38-generic",
            });
            mocks.operationFor.mockResolvedValueOnce({ id: "step-1", action: "RESTART" });
            mocks.operationFor.mockResolvedValueOnce(null);
            const items = [];
            for (let call = 0; call < 5; call++) items.push(...((await source?.pending(server, context)) ?? []));
            expect(items.map(({ kind, source: key, payload }) => [kind, key, payload])).toEqual([
                ["security.operation", "step-1:UPDATE_SECURITY", { action: "UPDATE_SECURITY", kernel: null }],
                [
                    "security.operation",
                    "step-1:SET_BOOT_KERNEL",
                    { action: "SET_BOOT_KERNEL", kernel: "7.0.0-44-generic" },
                ],
                ["reboot", "step-1:RESTART", { kernel: "7.0.0-44-generic", fallbackKernel: "7.0.0-38-generic" }],
                ["reboot", "step-1:RESTART", { kernel: null, fallbackKernel: null }],
            ]);
            for (const item of items) expect(asProtocolItem(item).kind).toBe(item.kind);
            expect(items[0]?.deadline).toEqual(new Date(NOW.getTime() + 6 * 3_600_000));
        });

        it("hands each state the step cares about to the step, a rollback as a failure", async () => {
            mocks.operationFor.mockResolvedValue({ id: "step-1", action: "RESTART" });
            const made = { kind: "reboot", source: "step-1:RESTART#1", revision: null, payload: {} };
            await source?.record(server, made, { ...succeeded, state: "RESTARTING" });
            await source?.record(server, made, { ...failed(null), output: "E: locked" });
            await source?.record(server, made, { ...succeeded, output: "done" });
            await source?.record(server, made, { ...failed("did not confirm"), state: "ROLLED_BACK" });
            expect(mocks.recordOperationFor.mock.calls).toEqual([
                [server.id, { id: "step-1", state: "RESTARTING", output: undefined, error: undefined }],
                [server.id, { id: "step-1", state: "FAILED", output: "E: locked", error: "The update failed." }],
                [server.id, { id: "step-1", state: "SUCCEEDED", output: "done", error: undefined }],
                [server.id, { id: "step-1", state: "FAILED", output: undefined, error: "did not confirm" }],
            ]);
        });

        it("keeps a restart's item while its Server is away, and hands the step what the Agent that came back says", async () => {
            mocks.restartingFor.mockResolvedValueOnce({ id: "step-1", action: "RESTART" }).mockResolvedValueOnce(null);
            expect(await source?.kept?.(server)).toEqual([{ kind: "reboot", source: "step-1:RESTART" }]);
            expect(await source?.kept?.(server)).toEqual([]);

            mocks.operationFor.mockResolvedValue(null);
            mocks.restartingFor.mockResolvedValue({ id: "step-1", action: "RESTART" });
            const made = { kind: "reboot", source: "step-1:RESTART", revision: null, payload: {} };
            await source?.record(server, made, {
                ...succeeded,
                output: "The Server restarted on kernel 7.0.0-45-generic.",
            });
            await source?.record(server, made, failed("The Server did not restart."));
            expect(mocks.recordOperationFor.mock.calls).toEqual([
                [
                    server.id,
                    {
                        id: "step-1",
                        state: "SUCCEEDED",
                        output: "The Server restarted on kernel 7.0.0-45-generic.",
                        error: undefined,
                    },
                ],
                [server.id, { id: "step-1", state: "FAILED", output: undefined, error: "The Server did not restart." }],
            ]);
        });

        it("tells the step which kernel did not boot when the Server came back on another one", async () => {
            mocks.operationFor.mockResolvedValue(null);
            mocks.restartingFor.mockResolvedValue({ id: "step-1", action: "RESTART" });
            const payload = { kernel: "7.0.0-45-generic", fallbackKernel: "7.0.0-44-generic" };
            const made = { kind: "reboot", source: "step-1:RESTART", revision: null, payload };
            const error = "The Server restarted on kernel 7.0.0-44-generic, not on kernel 7.0.0-45-generic.";
            await source?.record(server, made, { ...failed(error), data: { kernel: "7.0.0-44-generic" } });
            await source?.record(server, made, { ...succeeded, data: { kernel: "7.0.0-45-generic" } });
            expect(mocks.recordOperationFor.mock.calls).toEqual([
                [
                    server.id,
                    {
                        id: "step-1",
                        state: "FAILED",
                        output: undefined,
                        error,
                        unbooted: { kernel: "7.0.0-45-generic", running: "7.0.0-44-generic" },
                    },
                ],
                [server.id, { id: "step-1", state: "SUCCEEDED", output: undefined, error: undefined }],
            ]);
        });

        it("leaves a step alone that has moved on from the item's phase", async () => {
            const made = { kind: "security.operation", source: "step-1:UPDATE_SECURITY", revision: null, payload: {} };
            mocks.operationFor.mockResolvedValueOnce({ id: "step-1", action: "SET_BOOT_KERNEL", kernel: "7.0.0" });
            await source?.record(server, made, succeeded);
            mocks.operationFor.mockResolvedValueOnce({ id: "step-2", action: "UPDATE_SECURITY" });
            await source?.record(server, made, succeeded);
            mocks.operationFor.mockResolvedValueOnce(null);
            await source?.record(server, made, failed("late"));
            expect(mocks.recordOperationFor).not.toHaveBeenCalled();
        });
    });

    describe("security.keyRemoval", () => {
        const source = sourceOf("security.keyRemoval");
        const removal = { id: "removal-1", account: "root", fingerprint: `SHA256:${"A".repeat(43)}` };

        it("asks to remove a key while its request waits", async () => {
            mocks.removalPendingFor.mockResolvedValueOnce(removal).mockResolvedValueOnce(null);
            const [item] = (await source?.pending(server, context)) ?? [];
            expect(item).toEqual({
                kind: "security.keyRemoval",
                source: "removal-1",
                revision: null,
                payload: { account: "root", fingerprint: removal.fingerprint },
                deadline: new Date(NOW.getTime() + 15 * 60_000),
            });
            expect(item && asProtocolItem(item).kind).toBe("security.keyRemoval");
            expect(await source?.pending(server, context)).toEqual([]);
        });

        it("records how the removal went", async () => {
            const made = { kind: "security.keyRemoval", source: "removal-1", revision: null, payload: {} };
            await source?.record(server, made, { ...succeeded, data: { removed: 2 } });
            await source?.record(server, made, failed(null));
            await source?.record(server, made, { ...succeeded, state: "RESTARTING" });
            expect(mocks.recordRemovalFor.mock.calls).toEqual([
                [server, { id: "removal-1", state: "SUCCEEDED", removed: 2, error: undefined }],
                [server, { id: "removal-1", state: "FAILED", removed: 0, error: "The key could not be removed." }],
            ]);
        });
    });

    describe("cleanup", () => {
        const source = sourceOf("cleanup");
        const updatedAt = new Date("2026-12-01T09:30:00Z");
        const task = { id: "task-1", status: "PENDING", attempts: 0, mode: "UNINSTALL", eraseData: true, updatedAt };

        it("leases the task and makes one item per lease, while none runs", async () => {
            mocks.taskFor.mockResolvedValue(task);
            mocks.leaseTaskFor.mockResolvedValue({ id: "task-1", mode: "UNINSTALL", eraseData: true });
            const [item] = (await source?.pending(server, context)) ?? [];
            expect(item).toEqual({
                kind: "cleanup",
                source: `task-1:${updatedAt.toISOString()}`,
                revision: null,
                payload: { mode: "UNINSTALL", eraseData: true },
                deadline: new Date(NOW.getTime() + 24 * 3_600_000),
            });
            expect(item && asProtocolItem(item).kind).toBe("cleanup");
            expect(mocks.leaseTaskFor).toHaveBeenCalledWith(server);

            const running = {
                ...context,
                unfinished: [{ kind: "cleanup", state: "RUNNING", source: "lease-1", sentAt: NOW }],
            };
            expect(await source?.pending(server, running)).toEqual([]);
            // One that ended, its result still being recorded, does not hold back the task's next step.
            const ended = {
                ...context,
                unfinished: [{ kind: "cleanup", state: "SUCCEEDED", source: "lease-1", sentAt: NOW }],
            };
            expect(await source?.pending(server, ended)).toHaveLength(1);
            mocks.leaseTaskFor.mockResolvedValue(null);
            expect(await source?.pending(server, context)).toEqual([]);
            for (const other of [null, { ...task, status: "RUNNING" }, { ...task, status: "FAILED", attempts: 5 }]) {
                mocks.taskFor.mockResolvedValueOnce(other);
                expect(await source?.pending(server, context)).toEqual([]);
            }
            expect(mocks.leaseTaskFor).toHaveBeenCalledTimes(3);
        });

        it("does not lease a task the Server's Agent cannot run, so it is refused instead", async () => {
            mocks.taskFor.mockResolvedValue({ ...task, status: "FAILED", attempts: 2 });
            const [item] = (await source?.pending(server, { ...context, capable: () => false })) ?? [];
            expect(item?.payload).toEqual({ mode: "UNINSTALL", eraseData: true });
            expect(mocks.leaseTaskFor).not.toHaveBeenCalled();
        });

        it("makes no item for a draining Server, whatever its Agent can run", async () => {
            mocks.taskFor.mockResolvedValue({ ...task, mode: "DRAIN" });
            expect(await source?.pending(server, { ...context, capable: () => false })).toEqual([]);
            expect(await source?.pending(server, context)).toEqual([]);
            expect(mocks.leaseTaskFor).not.toHaveBeenCalled();
        });

        it("moves the task on: uninstalled, finalized, failed, or refused", async () => {
            const made = (mode: string) => ({
                kind: "cleanup",
                source: `task-1:${updatedAt.toISOString()}`,
                revision: null,
                payload: { mode, eraseData: false },
            });
            await source?.record(server, made("UNINSTALL"), succeeded);
            await source?.record(server, made("FINALIZE"), succeeded);
            await source?.record(server, made("FINALIZE"), failed("rm failed"));
            await source?.record(server, made("UNINSTALL"), { ...succeeded, state: "RESTARTING" });
            expect(mocks.completeTaskFor.mock.calls).toEqual([
                [server, "task-1", "UNINSTALLED", undefined],
                [server, "task-1", "FINALIZED", undefined],
                [server, "task-1", "FAILED", "rm failed"],
            ]);
            await source?.record(server, made("UNINSTALL"), { ...failed("no capability"), refused: true });
            expect(mocks.refuseTask).toHaveBeenCalledWith(server, "task-1", "no capability");
        });

        it("takes a result for a lease the task has left as done, and lets any other failure through", async () => {
            const { CleanupTaskMovedOnError } = await import("./compute-decommission.service");
            const made = { kind: "cleanup", source: "task-1:x", revision: null, payload: { mode: "UNINSTALL" } };
            const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
            onTestFinished(() => warn.mockRestore());
            mocks.completeTaskFor.mockRejectedValueOnce(new CleanupTaskMovedOnError("Cleanup task is unavailable."));
            await expect(source?.record(server, made, succeeded)).resolves.toBeUndefined();
            expect(warn).toHaveBeenCalledOnce();
            mocks.completeTaskFor.mockRejectedValueOnce(new Error("database restarting"));
            await expect(source?.record(server, made, succeeded)).rejects.toThrow("database restarting");
        });
    });

    describe("update", () => {
        const source = sourceOf("update");
        const task = {
            id: "task-9",
            platformVersion: "0.63.0",
            version: "0.63.0",
            sha256: "c".repeat(64),
            size: 31_457_280,
        };
        const made = { kind: "update", source: "task-9", revision: null, payload: {} };

        it("sends the queued update with the signed release that lists its binary", async () => {
            mocks.updatePendingFor.mockResolvedValue(task);
            mocks.readSignedRelease.mockResolvedValue({ release: "eyJ9", releaseSignature: "c2ln" });
            const [candidate] = (await source?.pending(server, context)) ?? [];
            expect(candidate).toMatchObject({ kind: "update", source: "task-9", revision: null });
            expect(asProtocolItem(candidate as never).payload).toEqual({
                release: "eyJ9",
                releaseSignature: "c2ln",
                version: "0.63.0",
                sha256: "c".repeat(64),
                size: 31_457_280,
            });
            expect(candidate?.deadline).toEqual(new Date(NOW.getTime() + 6 * 3_600_000));
            expect(mocks.readSignedRelease).toHaveBeenCalledWith("0.63.0");

            mocks.readSignedRelease.mockResolvedValue({ release: "eyJ9", releaseSignature: undefined });
            const [unsigned] = (await source?.pending(server, context)) ?? [];
            expect(unsigned?.payload).toMatchObject({ releaseSignature: "" });
            mocks.updatePendingFor.mockResolvedValue(null);
            expect(await source?.pending(server, context)).toEqual([]);
        });

        it.each([
            ["SUCCEEDED", succeeded, "SUCCEEDED", null],
            [
                "FAILED",
                failed("the release signature does not match"),
                "FAILED",
                "the release signature does not match",
            ],
            ["FAILED without a reason", failed(null), "FAILED", "The Agent update failed."],
            [
                "ROLLED_BACK",
                { ...failed("Agent 0.63.0 did not confirm within 90 seconds"), state: "ROLLED_BACK" as const },
                "ROLLED_BACK",
                "Agent 0.63.0 did not confirm within 90 seconds",
            ],
            ["refused", { ...failed("lacks update"), refused: true as const }, "FAILED", "lacks update"],
        ])("moves the task on when the item ends %s", async (_label, outcome, status, error) => {
            await source?.record(server, made, outcome);
            expect(mocks.recordUpdate).toHaveBeenCalledWith(server.id, "task-9", status, error);
        });

        it("leaves the task pending while the update restarts the Agent", async () => {
            await source?.record(server, made, { ...succeeded, state: "RESTARTING" });
            expect(mocks.recordUpdate).not.toHaveBeenCalled();
        });
    });

    describe("bundle.apply", () => {
        const source = sourceOf("bundle.apply");
        const payload = { version: "0.63.0", release: "eyJ9", releaseSignature: "c2ln" };
        const sha = "a".repeat(64);

        beforeEach(() => {
            mocks.desiredBundle.mockResolvedValue({ version: "0.63.0", sha256: sha });
            mocks.bundlePayload.mockResolvedValue(payload);
            mocks.installsBundle.mockResolvedValue(true);
        });

        it("makes one document per bundle until the Server installed it", async () => {
            const [candidate] = (await source?.pending(server, context)) ?? [];
            expect(candidate).toMatchObject({ kind: "bundle.apply", source: sha, revision: "0.63.0" });
            expect(asProtocolItem(candidate as never).payload).toEqual(payload);

            expect(await source?.pending({ ...server, bundleSha256: sha }, context)).toEqual([]);
            mocks.desiredBundle.mockResolvedValue(null);
            expect(await source?.pending(server, context)).toEqual([]);
            mocks.desiredBundle.mockResolvedValue({ version: "0.63.0", sha256: sha });
            mocks.bundlePayload.mockResolvedValue(null);
            expect(await source?.pending(server, context)).toEqual([]);
        });

        it("sends a bundle of the same version issued again, whose bytes and expiry differ", async () => {
            const installed = { ...server, bundleVersion: "0.63.0", bundleSha256: "b".repeat(64) };
            const [candidate] = (await source?.pending(installed, context)) ?? [];
            expect(candidate?.source).toBe(sha);
        });

        it("holds a newer bundle back from a running Server until its step of a Fastploy OS update", async () => {
            const older = { ...server, bundleVersion: "0.62.0", bundleSha256: "b".repeat(64) };
            mocks.installsBundle.mockResolvedValue(false);
            expect(await source?.pending(older, context)).toEqual([]);
            expect(mocks.installsBundle).toHaveBeenCalledWith(older, "0.63.0");
            mocks.installsBundle.mockResolvedValue(true);
            expect((await source?.pending(older, context))?.[0]?.source).toBe(sha);
        });

        it("records the bundle installed, and nothing for a failure", async () => {
            const made = { kind: "bundle.apply", source: `${sha}#2`, revision: "0.63.0", payload };
            await source?.record(server, made, failed("the Server bundle 0.63.0 expired"));
            expect(mocks.recordBundle).not.toHaveBeenCalled();
            await source?.record(server, made, succeeded);
            expect(mocks.recordBundle).toHaveBeenCalledWith(server.id, "0.63.0", sha);
        });
    });

    describe("proxy.upgrade", () => {
        const source = sourceOf("proxy.upgrade");

        it("asks for the proxy of the Server's step, one item per phase", async () => {
            mocks.proxyUpgradeFor.mockResolvedValue(null);
            expect(await source?.pending(server, context)).toEqual([]);
            mocks.proxyUpgradeFor.mockResolvedValue({ source: "step-1:2026-12-01T09:59:00.000Z", version: "0.64.0" });
            const [candidate] = (await source?.pending(server, context)) ?? [];
            expect(candidate).toMatchObject({
                kind: "proxy.upgrade",
                source: "step-1:2026-12-01T09:59:00.000Z",
                payload: { version: "0.64.0" },
            });
            expect(asProtocolItem(candidate as never).payload).toEqual({ version: "0.64.0" });
        });

        it("leaves the result to the step, which reads it", async () => {
            const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
            const made = { kind: "proxy.upgrade", source: "step-1:x", revision: null, payload: { version: "0.64.0" } };
            await source?.record(server, made, failed("fastploy-proxy 0.64.0 did not take over"));
            expect(warn).toHaveBeenCalledWith(expect.stringContaining("did not take over"));
            await source?.record(server, made, succeeded);
            expect(warn).toHaveBeenCalledTimes(1);
            warn.mockRestore();
        });
    });

    it("reads what several sources need once for each pass over a Server's work", async () => {
        const [workFor, buildsFor] = [vi.spyOn(taskService, "workFor"), vi.spyOn(buildQueueService, "workFor")];
        onTestFinished(() => {
            workFor.mockRestore();
            buildsFor.mockRestore();
        });
        workFor.mockResolvedValue({ runs: [], cancels: [] });
        buildsFor.mockResolvedValue({ runs: [], cancels: [] });
        mocks.restoreHeld.mockResolvedValue(true);
        const pass = () => pendingContext(server, { now: NOW, unfinished: [], capable: () => true });
        const first = pass();
        for (const kind of ["workloads.desired", "net.config", "volume.create", "build.run", "build.cancel"])
            expect(await sourceOf(kind)?.pending(server, first)).toEqual([]);
        await Promise.all([first.tasks(), first.tasks()]);
        expect(mocks.restoreHeld).toHaveBeenCalledExactlyOnceWith(server.computeId);
        expect(workFor).toHaveBeenCalledExactlyOnceWith(server.id, NOW);
        expect(buildsFor).toHaveBeenCalledExactlyOnceWith(server.id, NOW);
        await pass().held();
        expect(mocks.restoreHeld).toHaveBeenCalledTimes(2);
    });

    describe("runtime.check", () => {
        const source = sourceOf("runtime.check");
        const check = { source: "step-1:2026-12-01T09:59:00.000Z" };

        it("asks a capable Agent to check the runtime of its restarted Server", async () => {
            mocks.runtimeCheckFor.mockResolvedValue(check);
            const [candidate] = (await source?.pending(server, context)) ?? [];
            expect(candidate).toMatchObject({ kind: "runtime.check", source: check.source, payload: {} });
            expect(asProtocolItem(candidate as never).payload).toEqual({});

            expect(await source?.pending(server, { ...context, capable: () => false })).toEqual([]);
            mocks.runtimeCheckFor.mockResolvedValue(null);
            expect(await source?.pending(server, context)).toEqual([]);
        });

        it("records the answer on the step's check", async () => {
            const made = { kind: "runtime.check", source: check.source, revision: null, payload: {} };
            await source?.record(server, made, { ...succeeded, state: "RESTARTING" });
            expect(mocks.recordRuntimeCheck).not.toHaveBeenCalled();
            await source?.record(server, made, succeeded);
            expect(mocks.recordRuntimeCheck).toHaveBeenLastCalledWith(server.id, check.source, null);
            await source?.record(server, made, failed("a container could not drop to an unprivileged user"));
            expect(mocks.recordRuntimeCheck).toHaveBeenLastCalledWith(
                server.id,
                check.source,
                "a container could not drop to an unprivileged user",
            );
        });
    });
});
