import { createContext, useState } from "react";

/** Reads again what one prefix covers; resolves once the reads a change waits for are in. */
type ReadAgain = () => Promise<unknown>;

/** Several changes saved as one: while it runs, what they make stale is gathered instead of read again. */
class ChangeGroup {
    private gathered: Map<string, ReadAgain> | undefined;

    /** Keeps the read for the end of the running group, once per prefix; false when no group runs. */
    gather(prefix: string, readAgain: ReadAgain) {
        this.gathered?.set(prefix, readAgain);
        return this.gathered !== undefined;
    }

    /** Runs the changes, then reads again what those that succeeded made stale, even when a later one threw. */
    async run(changes: () => Promise<void>) {
        const gathered = new Map<string, ReadAgain>();
        this.gathered = gathered;
        try {
            await changes();
        } finally {
            this.gathered = undefined;
            await Promise.all([...gathered.values()].map((readAgain) => readAgain()));
        }
    }
}

/** The group the changes made below it join (`useApiMutation`); none outside one. */
export const ChangeGroupContext = createContext<ChangeGroup | null>(null);

export function useChangeGroup() {
    const [group] = useState(() => new ChangeGroup());
    return group;
}
