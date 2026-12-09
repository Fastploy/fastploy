import { type LiveChange, liveChangeSchema } from "@/shared/api/live";
import { liveChangeSignal } from "../signals/live-change.signal";

/**
 * The API and the worker both publish through PostgreSQL to the API's Socket.IO. A page hears every change committed
 * after its room was joined; changes are not stored, so after a broken connection pages read again instead of a replay.
 * A change can arrive twice, so a listener reads state again and never counts changes. Publish after the change is
 * committed, never inside its transaction, or a page may read the state before it.
 */
export const liveChanges = {
    /** One whose room or invalidation could not be read is logged instead. */
    publish(change: LiveChange) {
        const parsed = liveChangeSchema.safeParse(change);
        if (!parsed.success) {
            console.error("[Live changes] A change without what its room needs was not sent:", change);
            return;
        }
        void liveChangeSignal.publish(parsed.data);
    },

    /**
     * `reconnected` fires once the listening connection came back after it broke: changes sent meanwhile were lost, so
     * every open page should read again.
     */
    subscribe(listener: (change: LiveChange) => void, reconnected: () => void): () => void {
        const listening = liveChangeSignal.listen(listener, reconnected);
        return () => void listening.then((stop) => stop());
    },
};
