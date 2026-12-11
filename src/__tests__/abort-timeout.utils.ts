/**
 * Vitest's fake timers, which `AbortSignal.timeout` follows here too: Node times it natively, so a spec that advances
 * the clock would never see such a limit pass. `vi.useRealTimers` and `vi.restoreAllMocks` undo it.
 */
export function fakeAbortTimeouts() {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new DOMException("The operation timed out.", "TimeoutError")), ms);
        return controller.signal;
    });
}
