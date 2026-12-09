import { type SetStateAction, useCallback, useEffect, useRef, useState } from "react";

type OptionsState<T> =
    | { status: "ready" | "loading"; items: T[]; error: null }
    | { status: "error"; items: T[]; error: string };

export function useAsyncOptions<T>(fallbackError: string) {
    const [state, setState] = useState<OptionsState<T>>({ status: "ready", items: [], error: null });

    const latestRequest = useRef(0);
    useEffect(
        () => () => {
            latestRequest.current += 1;
        },
        [],
    );
    const replaceState = useCallback((next: SetStateAction<OptionsState<T>>) => {
        latestRequest.current += 1;
        setState(next);
    }, []);

    const load = useCallback(
        async (fetchOptions: () => Promise<T[] | undefined>) => {
            const request = ++latestRequest.current;
            setState((current) => ({ ...current, status: "loading", error: null }));
            try {
                const items = (await fetchOptions()) ?? [];
                if (request !== latestRequest.current) return undefined;
                setState({ status: "ready", items, error: null });
                return items;
            } catch (error) {
                if (request !== latestRequest.current) return undefined;
                setState({ status: "error", items: [], error: error instanceof Error ? error.message : fallbackError });
                return undefined;
            }
        },
        [fallbackError],
    );

    return { state, load, setState: replaceState };
}
