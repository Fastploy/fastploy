/** `loopback`: only from inside it (127.0.0.1 or ::1). */
type Listener = { port: number; loopback: boolean };

const LISTEN = "0A";
const LOOPBACK = new Set(["0100007F", "00000000000000000000000001000000"]);

export function listeners(procNetTcp: string): Listener[] {
    const found = new Map<string, Listener>();
    for (const line of procNetTcp.split("\n")) {
        const [, local, , state] = line.trim().split(/\s+/);
        if (state !== LISTEN || !local?.includes(":")) continue;
        const [address, hexPort] = local.split(":");
        const listener = { port: Number.parseInt(hexPort, 16), loopback: LOOPBACK.has(address) };
        found.set(`${listener.port}:${listener.loopback}`, listener);
    }
    return [...found.values()].sort((a, b) => a.port - b.port);
}

/** Undefined when it may still be starting: it listens nowhere yet, or on `port` for everyone. */
export function portMismatch(port: number, found: Listener[]): string | undefined {
    if (!found.length || found.some((listener) => listener.port === port && !listener.loopback)) return undefined;
    if (found.some((listener) => listener.port === port))
        return `The App listens on port ${port} only inside its Replica (127.0.0.1), so nothing reaches it. Make it listen on 0.0.0.0:${port}.`;
    const others = [...new Set(found.filter(({ loopback }) => !loopback).map(({ port: other }) => other))];
    if (!others.length) return undefined;
    const list = others.join(", ");
    return `The App listens on port ${list}, not ${port}. Change the service's port to ${others[0]}, or make the App listen on ${port}.`;
}
