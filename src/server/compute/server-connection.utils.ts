/** Three heartbeats missed (one every 15 seconds), when the runtime counts it lost. */
export const SERVER_QUIET_MS = 45_000;

export function serverConnected(server: { sessionOpen: boolean; heartbeatAt?: Date | null }, now: Date): boolean {
    if (server.sessionOpen) return true;
    return !!server.heartbeatAt && now.getTime() - server.heartbeatAt.getTime() <= SERVER_QUIET_MS;
}

/** A Compute without an active Server keeps the status it has. */
export function computeStatusFrom(current: string, connected: boolean[]): string {
    if (connected.length === 0) return current;
    return connected.some(Boolean) ? "READY" : "UNREACHABLE";
}
