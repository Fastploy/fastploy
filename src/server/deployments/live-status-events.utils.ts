import type { LiveChange } from "@/shared/api/live";
import { liveChanges } from "../utils/live-changes.utils";

/** A Compute's status changes every App on it. */
export type LiveStatusEvent = { appId: string } | { computeId: string };

type LiveStatusListener = (event: LiveStatusEvent) => void | Promise<void>;
type Subscriber = { listener: LiveStatusListener; reconnected: () => void };

const subscribers = new Set<Subscriber>();
let stopListening: (() => void) | undefined;

export function liveStatusEventOf(change: LiveChange): LiveStatusEvent | undefined {
    if (change.topic === "app") return { appId: change.id };
    if (change.topic === "build") return { appId: change.appId };
    if (change.topic === "compute") return { computeId: change.id };
    return undefined;
}

/**
 * One listening connection on `fastploy_live_change` for every stream. An event only says what to read again from
 * PostgreSQL; it carries no state and nothing reads the Compute.
 */
export const liveStatusEvents = {
    /**
     * `reconnected` fires once the listening connection came back after it broke: changes sent meanwhile were lost, so
     * the stream should start over from a snapshot.
     */
    subscribe(listener: LiveStatusListener, reconnected: () => void = () => undefined): () => void {
        const subscriber = { listener, reconnected };
        subscribers.add(subscriber);
        stopListening ??= liveChanges.subscribe(deliver, () => {
            for (const { reconnected } of subscribers) reconnected();
        });
        return () => {
            subscribers.delete(subscriber);
            if (subscribers.size > 0 || !stopListening) return;
            const stop = stopListening;
            stopListening = undefined;
            stop();
        };
    },
};

function deliver(change: LiveChange) {
    const event = liveStatusEventOf(change);
    if (!event) return;
    for (const { listener } of subscribers)
        Promise.resolve(listener(event)).catch((error) =>
            console.error("[LiveStatus] A live status listener failed:", error),
        );
}
