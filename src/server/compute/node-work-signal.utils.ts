import { nodeWorkSignal } from "../signals/node-work.signal";

/** Rather than at the Agent's next pull. */
export function signalNodeWork(nodeId: string) {
    void nodeWorkSignal.publish({ nodeId });
}
