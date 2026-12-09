import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import net from "node:net";

/**
 * Keeps integration tests off the internet: an answer from a real service depends on the machine and the hour, and made
 * specs fail under load. Every socket the test process opens, fetch's included, may reach loopback, the private and
 * link-local ranges, Tailscale's addresses, and a Unix socket (Docker and Testcontainers); MinIO and PostgreSQL run in
 * containers published on loopback. Anything else fails with the address it tried. A hostname is checked once it
 * resolves. A spec that must reach a real service, such as the opt-in R2 proof run by hand, names its hosts in
 * FP_TEST_INTERNET_HOSTS (comma-separated).
 */
const LOCAL = new net.BlockList();
for (const [address, prefix] of [
    ["127.0.0.0", 8],
    ["10.0.0.0", 8],
    ["172.16.0.0", 12],
    ["192.168.0.0", 16],
    ["169.254.0.0", 16],
    // Tailscale, where the opt-in proofs' machines and the CI VMs are.
    ["100.64.0.0", 10],
    ["0.0.0.0", 8],
] as const) {
    LOCAL.addSubnet(address, prefix, "ipv4");
}
LOCAL.addAddress("::1", "ipv6");
LOCAL.addAddress("::", "ipv6");
LOCAL.addSubnet("fc00::", 7, "ipv6");
LOCAL.addSubnet("fe80::", 10, "ipv6");

export class InternetRefusedError extends Error {}

/** Whether an IP address is loopback, private, link-local or Tailscale's. */
export function isLocalAddress(address: string): boolean {
    const ipv4 = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)?.[1] ?? address;
    return LOCAL.check(ipv4, net.isIPv6(ipv4) ? "ipv6" : "ipv4");
}

/** The hosts the run itself names: Docker's and Testcontainers' when they are remote, and an opt-in spec's. */
function namedHosts(env: Readonly<Record<string, string | undefined>>): Set<string> {
    const dockerHost = env.DOCKER_HOST?.startsWith("tcp://") ? new URL(env.DOCKER_HOST).hostname : undefined;
    return new Set(
        ["localhost", dockerHost, env.TESTCONTAINERS_HOST_OVERRIDE, ...(env.FP_TEST_INTERNET_HOSTS ?? "").split(",")]
            .map((host) => host?.trim().toLowerCase())
            .filter((host): host is string => Boolean(host)),
    );
}

function refusal(host: string, port: unknown, address = host) {
    const resolved = address === host ? "" : ` (${address})`;
    return new InternetRefusedError(
        `Integration tests do not reach the internet: ${host}:${String(port)}${resolved}. Serve what the test needs ` +
            "itself or stub it, such as a registry lookup (mock @/server/adapters/container-registry.adapter as " +
            "image-tag-deploy.integration.spec.ts does), docs/testing-and-ci-pitfalls.md, rule 3.",
    );
}

type Lookup = NonNullable<net.TcpSocketConnectOpts["lookup"]>;

/** A lookup that fails a name resolving outside the local ranges, so the socket never connects there. */
function guardedLookup(original: Lookup | undefined, port: unknown): Lookup {
    const lookup = (original ?? dnsLookup) as Lookup;
    return ((hostname, options, callback) =>
        lookup(hostname, options, (error, address, family) => {
            const addresses = Array.isArray(address)
                ? (address as LookupAddress[]).map((entry) => entry.address)
                : [address];
            const outside = error ? undefined : addresses.find((entry) => !isLocalAddress(entry));
            if (outside) callback(refusal(hostname, port, outside), "", 0);
            else callback(error, address, family);
        })) as Lookup;
}

type ConnectOptions = net.TcpSocketConnectOpts & { path?: string };

/** The options with the destination checked: throws for an outside address, guards the lookup of a name. */
function guarded(options: ConnectOptions, allowed: Set<string>): ConnectOptions {
    if (options.path) return options;
    const host = options.host ?? "localhost";
    if (net.isIP(host)) {
        if (!isLocalAddress(host)) throw refusal(host, options.port);
        return options;
    }
    if (allowed.has(host.toLowerCase())) return options;
    return { ...options, lookup: guardedLookup(options.lookup, options.port) };
}

/** Patches net.Socket's connect and fetch for the process; returns the function that restores them. */
export function installInternetGuard(env: Readonly<Record<string, string | undefined>> = process.env): () => void {
    const allowed = namedHosts(env);
    const connect = net.Socket.prototype.connect;
    const realFetch = globalThis.fetch;
    net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
        const [first] = args;
        // net.connect and tls.connect pass their normalized arguments, an array whose first entry is the options.
        if (Array.isArray(first) && first[0] && typeof first[0] === "object") {
            first[0] = guarded(first[0] as ConnectOptions, allowed);
        } else if (first && typeof first === "object") {
            args[0] = guarded(first as ConnectOptions, allowed);
        } else if (typeof first === "number" && typeof args[1] === "string") {
            // socket.connect(port, host[, listener]): the options form carries the guarded lookup of a name.
            args.splice(0, 2, guarded({ port: first, host: args[1] }, allowed));
        }
        return Reflect.apply(connect, this, args);
    } as typeof connect;
    globalThis.fetch = async (input, init) => {
        try {
            return await realFetch(input, init);
        } catch (error) {
            // fetch wraps a socket's failure in "fetch failed"; the refusal says what was reached.
            if (error instanceof Error && error.cause instanceof InternetRefusedError) throw error.cause;
            throw error;
        }
    };
    return () => {
        net.Socket.prototype.connect = connect;
        globalThis.fetch = realFetch;
    };
}
