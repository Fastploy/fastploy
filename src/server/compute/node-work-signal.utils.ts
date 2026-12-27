import type { AgentWorkKind } from "@/shared/agent-protocol/v1";
import { nodeWorkSignal } from "../signals/node-work.signal";

/** What a change of an App's endpoints, such as a Replica that became ready, changes on every Server. */
export const ENDPOINT_WORK: readonly AgentWorkKind[] = ["net.config", "proxy.config"];

/**
 * Rather than at the Agent's next pull. With `kinds` only their sources are read, which is a fraction of a Server's
 * work; the worker's 5-minute pass reads them all.
 */
export function signalNodeWork(nodeId: string, kinds?: readonly AgentWorkKind[]) {
    void nodeWorkSignal.publish({ nodeId, ...(kinds ? { kinds: [...kinds] } : {}) });
}
