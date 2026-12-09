import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import type { OutputOf } from "@/shared/api/client";
import { v1Contracts } from "@/shared/contracts/v1";
import { databaseEngines } from "@/shared/model/fastploy-file.model";
import { POSTGRES_MAJORS } from "@/shared/postgres/postgres-catalog";
import { api, failure, headers } from "../api";
import { type Command, type Input, text } from "../command";
import { type CliContext, type Env, token } from "../context";
import { CliError } from "../errors";
import { linkedStack } from "../workspace";
import { ENVIRONMENT_OPTION, linkedService } from "./logs";

/** It never reaches the output. */
type Connection = OutputOf<typeof v1Contracts.getTunnelConnection>;

/** Node's WebSocket takes request headers, which the DOM's type does not declare. */
type NodeWebSocket = new (url: string, init: { headers: Record<string, string> }) => WebSocket;

/** Refusals that hold for every connection: the key, the access, or the database itself. */
const FINAL = new Set([4401, 4403, 4404]);
const HOST = "127.0.0.1";

type Tunnel = { port: number; stopped: AbortSignal; close(): void };

/** `stopped` aborts, with the error, once Fastploy refuses in a way no new connection changes. */
async function listen(context: CliContext, appId: string, port: number): Promise<Tunnel> {
    const url = `${context.origin.replace(/^http/, "ws")}/api/database-tunnel/${appId}`;
    const auth = headers(context, { authorization: `Bearer ${await token(context)}` });
    const stop = new AbortController();
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
        sockets.add(socket.on("close", () => sockets.delete(socket)));
        carry(context, socket, new (WebSocket as unknown as NodeWebSocket)(url, { headers: auth }), stop);
    });
    server.listen(port, HOST);
    await once(server, "listening").catch((error: Error) => {
        throw new CliError(`Cannot listen on ${HOST}:${port} (${error.message}). Choose another --port.`);
    });
    const close = () => {
        server.close();
        for (const socket of sockets) socket.destroy();
    };
    return { port: (server.address() as net.AddressInfo).port, stopped: stop.signal, close };
}

function carry(context: CliContext, socket: net.Socket, connection: WebSocket, stop: AbortController) {
    let ended = false;
    const end = () => {
        ended = true;
        connection.close();
    };
    connection.binaryType = "arraybuffer";
    connection.onopen = () => socket.on("data", (chunk) => connection.send(chunk));
    connection.onmessage = ({ data }) => socket.write(Buffer.from(data as ArrayBuffer));
    connection.onerror = () => {
        if (!ended)
            context.log(`Cannot reach ${context.origin} for the tunnel. Check the address and your connection.`);
    };
    connection.onclose = ({ code, reason }) => {
        socket.end();
        if (code < 4000) return;
        const error = failure(context, code - 4000, { detail: reason });
        context.log(error.message);
        if (FINAL.has(code)) stop.abort(error);
    };
    socket.on("close", end);
    socket.on("error", end);
}

export function tunnelVariables(connection: Connection, port: number): Env {
    const url = new URL(connection.url);
    url.hostname = HOST;
    url.port = String(port);
    if (connection.appType !== "POSTGRES") return { DATABASE_URL: url.href };
    return {
        DATABASE_URL: url.href,
        PGHOST: HOST,
        PGPORT: String(port),
        PGUSER: connection.username,
        PGPASSWORD: connection.password,
        PGDATABASE: connection.database,
    };
}

/**
 * Ctrl+C belongs to the command, such as psql cancelling a query, so it does not close the tunnel under it. With --json
 * the command's output goes to stderr, so stdout stays one JSON document.
 */
async function runThrough(context: CliContext, [program, ...args]: string[], variables: Env): Promise<number> {
    const keep = () => undefined;
    process.on("SIGINT", keep);
    try {
        const child = spawn(program, args, {
            stdio: ["inherit", context.json ? 2 : "inherit", "inherit"],
            env: { ...context.env, ...variables } as NodeJS.ProcessEnv,
        });
        const [code] = (await once(child, "exit").catch((error: Error) => {
            throw new CliError(`Cannot run ${program}: ${error.message}`);
        })) as [number | null];
        return code ?? 1;
    } finally {
        process.off("SIGINT", keep);
    }
}

function localPort(input: Input) {
    const port = Number(text(input, "port") ?? 0);
    if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new CliError("--port takes a port number.");
    return port;
}

export const dbConnect: Command = {
    name: "db connect",
    changes: true,
    summary:
        "A tunnel from this computer to a database, for psql and other clients, without public access; after --, a command to run with DATABASE_URL pointing at it",
    usage: "<service> [-- <command...>]",
    options: { ...ENVIRONMENT_OPTION.options, port: { type: "string" } },
    help: { ...ENVIRONMENT_OPTION.help, port: "The local port to listen on (any free one)" },
    async run(context, input) {
        const { client, service: picked } = await linkedService(context, input);
        if (picked.appType === "APP")
            throw new CliError(`${picked.name} is not a database. fastploy db connect reaches databases.`);
        const port = localPort(input);
        const command = input.passthrough;
        const connection = command.length
            ? await client.call(v1Contracts.getTunnelConnection, { params: { appId: picked.appId } })
            : undefined;
        const tunnel = await listen(context, picked.appId, port);
        try {
            if (connection) {
                const exitCode = await runThrough(context, command, tunnelVariables(connection, tunnel.port));
                return { data: { service: picked.name, exitCode }, text: "", exitCode };
            }
            const shown = { service: picked.name, host: HOST, port: tunnel.port };
            context.print(
                context.json ? JSON.stringify(shown) : `Tunnel to ${picked.name} on localhost:${tunnel.port}`,
            );
            if (!context.json) context.log("Press Ctrl+C to close it.");
            await once(tunnel.stopped, "abort");
            throw tunnel.stopped.reason;
        } finally {
            tunnel.close();
        }
    },
};

function databaseRequest(input: Input) {
    const engine = input.positionals[0];
    if (!engine || !Object.hasOwn(databaseEngines, engine))
        throw new CliError(`Name the engine: ${Object.keys(databaseEngines).join(", ")}.`);
    const version = text(input, "version");
    if (version === undefined) return { engine: engine as keyof typeof databaseEngines };
    const major = Number(version);
    if (engine !== "postgres") throw new CliError("Only PostgreSQL takes --version.");
    if (!POSTGRES_MAJORS.includes(major as (typeof POSTGRES_MAJORS)[number]))
        throw new CliError(`--version takes ${POSTGRES_MAJORS.join(" or ")}.`);
    return { engine: "postgres" as const, postgresMajor: major as (typeof POSTGRES_MAJORS)[number] };
}

export const dbCreate: Command = {
    name: "db create",
    changes: true,
    summary:
        "Add a database to the linked Environment from its template, with generated credentials and daily backups, and start it; PostgreSQL on the major version you choose",
    usage: "<postgres|mysql|mariadb|mongodb|clickhouse|redis>",
    options: { ...ENVIRONMENT_OPTION.options, name: { type: "string" }, version: { type: "string" } },
    help: {
        ...ENVIRONMENT_OPTION.help,
        name: "The service's name (the engine's, numbered when taken)",
        version: `PostgreSQL's major version: ${POSTGRES_MAJORS.join(" or ")} (the newest settled one when left out)`,
    },
    async run(context, input) {
        const request = databaseRequest(input);
        const client = api(context);
        const { stack } = await linkedStack(context, client, text(input, "environment"));
        const created = await client.call(v1Contracts.createDatabase, {
            params: { environmentId: stack.environmentId },
            body: { ...request, ...(text(input, "name") ? { name: text(input, "name") } : {}) },
        });
        const { deploymentId } = await client.call(v1Contracts.deployApp, {
            params: { appId: created.appId },
            query: {},
        });
        const version = created.postgresMajor ? ` (PostgreSQL ${created.postgresMajor})` : "";
        return {
            data: { ...created, deploymentId },
            text: `Added ${created.name}${version} to ${stack.environment.name} and started it. Follow it with fastploy logs ${created.name} --deployment.`,
        };
    },
};
