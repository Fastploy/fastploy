const mocks = vi.hoisted(() => ({
    runStackDeployment: vi.fn(),
    runQueuedStackDeployments: vi.fn(),
    runLifecycle: vi.fn(),
    reconcileLifecycle: vi.fn(),
    followRollout: vi.fn(),
    replicasChanged: vi.fn(),
    serverConnected: vi.fn(),
    tickRollouts: vi.fn(),
    reconcileBackups: vi.fn(),
    reconcileDeletions: vi.fn(),
    deliverWork: vi.fn(),
    reconcileWork: vi.fn(),
    updateReported: vi.fn(),
    advanceUpdates: vi.fn(),
}));
vi.mock("./jobs/stack-deployment-runner.service", () => ({
    default: { run: mocks.runStackDeployment, runQueued: mocks.runQueuedStackDeployments },
}));
vi.mock("@/server/stacks/stack-lifecycle.service", () => ({
    default: { run: mocks.runLifecycle, reconcile: mocks.reconcileLifecycle },
}));
vi.mock("./jobs/runtime-reconciler.service", () => ({
    default: {
        follow: mocks.followRollout,
        replicasChanged: mocks.replicasChanged,
        serverConnected: mocks.serverConnected,
        tick: mocks.tickRollouts,
    },
}));
vi.mock("./jobs/backup-scheduler.service", () => ({ default: { reconcile: mocks.reconcileBackups } }));
vi.mock("./jobs/app-deletion-reconciler.service", () => ({ default: { reconcile: mocks.reconcileDeletions } }));
vi.mock("@/server/compute/agent-work.service", () => ({
    default: { deliver: mocks.deliverWork, reconcile: mocks.reconcileWork },
}));
vi.mock("@/server/compute/system-update.service", () => ({
    default: { reported: mocks.updateReported, advanceRuns: mocks.advanceUpdates },
}));

import { appDeletionSignal } from "@/server/signals/app-deletion.signal";
import { backupSchedulesSignal } from "@/server/signals/backup-schedules.signal";
import { nodeWorkSignal } from "@/server/signals/node-work.signal";
import { replicaSignal } from "@/server/signals/replica.signal";
import { rolloutSignal } from "@/server/signals/rollout.signal";
import { serverConnectedSignal } from "@/server/signals/server-connected.signal";
import { stackDeploymentSignal } from "@/server/signals/stack-deployment.signal";
import { stackLifecycleSignal } from "@/server/signals/stack-lifecycle.signal";
import { systemUpdateSignal } from "@/server/signals/system-update.signal";
import { listenForSignals } from "./signals";

/** The handler the worker gave a channel, and what it does after its connection came back. */
function handlers<Payload>(signal: {
    listen: (handle: (payload: Payload) => unknown, reconnected?: () => unknown) => unknown;
}) {
    const call = vi.mocked(signal.listen).mock.calls[0];
    assert.isDefined(call);
    const [handle, reconnected] = call;
    return { handle, reconnected: () => reconnected?.() };
}

describe("the worker's signals", () => {
    beforeEach(() => vi.clearAllMocks());

    it("runs what each signal points at, and reads the rows again after a reconnect", async () => {
        const stop = await listenForSignals();

        handlers(stackDeploymentSignal).handle({ stackDeploymentId: "stack-deployment-1" });
        handlers(stackDeploymentSignal).reconnected();
        expect(mocks.runStackDeployment).toHaveBeenCalledWith("stack-deployment-1");
        expect(mocks.runQueuedStackDeployments).toHaveBeenCalledOnce();

        handlers(stackLifecycleSignal).handle({ operationId: "operation-1" });
        handlers(stackLifecycleSignal).reconnected();
        expect(mocks.runLifecycle).toHaveBeenCalledWith("operation-1");
        expect(mocks.reconcileLifecycle).toHaveBeenCalledOnce();

        handlers(rolloutSignal).handle({ appId: "app-1", deploymentId: "deployment-1" });
        handlers(rolloutSignal).reconnected();
        expect(mocks.followRollout).toHaveBeenCalledWith("app-1");
        expect(mocks.tickRollouts).toHaveBeenCalledOnce();

        // A complete signal names every Replica that changed; one that holds only the first reads all of the Server's.
        handlers(replicaSignal).handle({ serverId: "server-1", replicaIds: ["replica-1"], complete: true });
        handlers(replicaSignal).handle({ serverId: "server-2", replicaIds: ["replica-2"], complete: false });
        handlers(replicaSignal).reconnected();
        expect(mocks.replicasChanged.mock.calls).toEqual([
            ["server-1", ["replica-1"]],
            ["server-2", undefined],
        ]);
        expect(mocks.tickRollouts).toHaveBeenCalledTimes(2);

        handlers(serverConnectedSignal).handle({ serverId: "server-1" });
        handlers(serverConnectedSignal).reconnected();
        expect(mocks.serverConnected.mock.calls).toEqual([["server-1"], []]);

        handlers(backupSchedulesSignal).handle({});
        handlers(backupSchedulesSignal).reconnected();
        expect(mocks.reconcileBackups).toHaveBeenCalledTimes(2);

        handlers(appDeletionSignal).handle({});
        handlers(appDeletionSignal).reconnected();
        expect(mocks.reconcileDeletions).toHaveBeenCalledTimes(2);

        handlers(nodeWorkSignal).handle({ nodeId: "server-1", kinds: ["net.config"] });
        handlers(nodeWorkSignal).reconnected();
        expect(mocks.deliverWork).toHaveBeenCalledWith("server-1", { kinds: ["net.config"] });
        expect(mocks.reconcileWork).toHaveBeenCalledOnce();

        handlers(systemUpdateSignal).handle({ computeId: "compute-1" });
        handlers(systemUpdateSignal).reconnected();
        expect(mocks.updateReported).toHaveBeenCalledWith("compute-1");
        expect(mocks.advanceUpdates).toHaveBeenCalledOnce();

        await stop();
    });
});
