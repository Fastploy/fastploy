import { useCallback, useRef } from "react";

export function useSingleFlightCallback<T, Args extends unknown[]>(callback: (...args: Args) => Promise<T>) {
    const activeRequest = useRef<Promise<T> | null>(null);

    return useCallback(
        (...args: Args) => {
            if (activeRequest.current) return activeRequest.current;

            const request = callback(...args).finally(() => {
                if (activeRequest.current === request) activeRequest.current = null;
            });
            activeRequest.current = request;
            return request;
        },
        [callback],
    );
}
