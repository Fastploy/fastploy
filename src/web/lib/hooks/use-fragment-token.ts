import { useEffect, useState } from "react";

/**
 * Reads a `#token=` link fragment once and clears it from the address bar. A fragment never reaches the
 * server, its logs or a Referer header. `undefined` until mounted, then the token or an empty string.
 */
export function useFragmentToken() {
    const [token, setToken] = useState<string>();
    useEffect(() => {
        const hash = window.location.hash;
        setToken(hash.startsWith("#token=") ? decodedOrEmpty(hash.slice(7)) : "");
        if (hash) window.history.replaceState(null, "", window.location.pathname);
    }, []);
    return token;
}

/** A malformed escape in a hand-edited link reads as a missing token rather than crashing the page. */
function decodedOrEmpty(value: string) {
    try {
        return decodeURIComponent(value);
    } catch {
        return "";
    }
}
