import { lookup } from "node:dns/promises";
import net from "node:net";

const DOCKER_HOSTNAME = "host.docker.internal";
/** PostgreSQL's SSLRequest: a server answers it with one byte, `S` or `N`, before anything else is said. */
const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]);

/**
 * Pins Docker Desktop's internal hostname to its current IPv4 address.
 * Long-running parallel integration suites can otherwise lose the embedded DNS
 * entry while their disposable PostgreSQL containers are still active.
 */
export async function pinDockerHost(value: string): Promise<string> {
    if (!value.includes(DOCKER_HOSTNAME)) return value;

    try {
        const { address } = await lookup(DOCKER_HOSTNAME, { family: 4 });
        return value.replaceAll(DOCKER_HOSTNAME, address);
    } catch {
        return value;
    }
}

/** How a PostgreSQL server's address behaved: it answered, refused the connection, or took it and said nothing. */
type PostgresReach = "answers" | "refused" | "silent";

/**
 * Asks the PostgreSQL server at host:port whether it speaks TLS, which it answers at once, before any password. A
 * container runtime whose port forwarding broke takes the connection on this machine and never passes it on: OrbStack
 * did so after it restarted its Docker engine, and Prisma then said only P1001.
 */
export function reachPostgres(host: string, port: number, timeoutMs = 3_000): Promise<PostgresReach> {
    return new Promise((resolve) => {
        const socket = net.connect({ host, port });
        const finish = (reach: PostgresReach) => {
            socket.destroy();
            resolve(reach);
        };
        socket.setTimeout(timeoutMs, () => finish("silent"));
        socket.once("connect", () => socket.write(SSL_REQUEST));
        socket.once("data", () => finish("answers"));
        socket.once("error", () => finish("refused"));
        socket.once("close", () => finish("silent"));
    });
}
