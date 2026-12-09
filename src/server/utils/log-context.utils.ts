import { AsyncLocalStorage } from "node:async_hooks";

type LogContext = {
    requestId?: string;
    organizationId?: string;
    /** Only while the work used one Compute. */
    computeId?: string;
    job?: string;
};

type Store = LogContext & { notes: boolean; computes?: Set<string> };

/**
 * One store per process, not per module copy: the bundle's chunks and a dev reload can each load this module, and a
 * request that enters through one copy may be served by another.
 */
const STORAGE_KEY = Symbol.for("fastploy.log-context");
const shared = globalThis as typeof globalThis & { [STORAGE_KEY]?: AsyncLocalStorage<Store> };
shared[STORAGE_KEY] ??= new AsyncLocalStorage<Store>();
const storage = shared[STORAGE_KEY];

/**
 * Takes nothing from the work that started it. With `notes`, for work that follows one thread such as a request, what
 * it learns (`noteLogContext`) joins the context; work that runs many things side by side names only what `fields` say.
 */
export function withLogContext<T>(fields: LogContext, work: () => T, { notes = false } = {}): T {
    return storage.run({ ...fields, notes }, work);
}

export function forComputeLogContext<T>(computeId: string, work: () => T): T {
    return withLogContext({ ...currentLogContext(), computeId }, work);
}

/** A connection opened in it, such as the signal listener, keeps no request's context for its later events. */
export function outsideLogContext<T>(work: () => T): T {
    return storage.exit(work);
}

/** A Compute counts only while the work used one: work that used two names none. */
export function noteLogContext({ computeId, ...fields }: LogContext): void {
    const store = storage.getStore();
    if (!store?.notes) return;
    Object.assign(store, fields);
    if (!computeId || store.computeId === computeId) return;
    store.computes ??= new Set(store.computeId ? [store.computeId] : []);
    store.computes.add(computeId);
    store.computeId = store.computes.size === 1 ? computeId : undefined;
}

export function currentLogContext(): LogContext {
    const { computes: _computes, notes: _notes, ...fields } = storage.getStore() ?? { notes: false };
    return fields;
}
