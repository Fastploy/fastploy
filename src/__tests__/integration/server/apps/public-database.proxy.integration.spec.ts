import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import mysql from "mysql2/promise";
import { Client } from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { testContainerOwnerLabels } from "@/__tests__/testcontainers-owner.utils";
import {
    type PublicDatabaseRoutesSource,
    publicDatabaseRoutes,
    TLS_GATE_PORT,
} from "@/server/apps/public-database.utils";
import { proxyPlan } from "@/server/runtime/proxy-plan.utils";
import type { ProxyConfig } from "@/shared/agent-protocol/v1/proxy";

const execFileAsync = promisify(execFile);

const POSTGRES_IMAGE = "postgres:18.7-trixie@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328";
const MARIADB_IMAGE = "mariadb:12.3.3@sha256:2bdff1534a7e569fecaf4b10b66ad0d410806e382d9db29ba305448addda97c4";
const PASSWORD = "public-access-password";
const CERTIFICATE_ID = "0a1b2c3d-0045-4000-8000-000000000045";
const ORDERS = "orders.c1.fastploy.test";
const SHOP = "shop.c1.fastploy.test";
/** An address range no connection of this test comes from. */
const ELSEWHERE = "203.0.113.0/24";

function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = createServer();
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            server.close(() => (typeof address === "object" && address ? resolve(address.port) : reject()));
        });
    });
}

/** A CA and a wildcard leaf for the Compute's names, as Let's Encrypt would issue it, made with the openssl CLI. */
async function issueCertificate(directory: string) {
    const file = (name: string) => path.join(directory, name);
    const openssl = (...args: string[]) => execFileAsync("openssl", args, { cwd: directory });
    await writeFile(file("ca.ext"), "basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n");
    await writeFile(
        file("leaf.ext"),
        "basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n" +
            "extendedKeyUsage=serverAuth\nsubjectAltName=DNS:*.c1.fastploy.test\n",
    );
    await openssl("genrsa", "-out", "ca.key", "2048");
    await openssl("req", "-new", "-key", "ca.key", "-subj", "/CN=Fastploy test CA", "-out", "ca.csr");
    await openssl(
        "x509",
        "-req",
        "-in",
        "ca.csr",
        "-signkey",
        "ca.key",
        "-days",
        "2",
        "-extfile",
        "ca.ext",
        "-out",
        "ca.pem",
    );
    await openssl("genrsa", "-out", "leaf.key", "2048");
    await openssl("req", "-new", "-key", "leaf.key", "-subj", "/CN=*.c1.fastploy.test", "-out", "leaf.csr");
    await openssl(
        "x509",
        ...["-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-days", "2"],
        ...["-extfile", "leaf.ext", "-out", "leaf.pem"],
    );
    return {
        ca: await readFile(file("ca.pem"), "utf8"),
        chain: await readFile(file("leaf.pem"), "utf8"),
        certFile: file("leaf.pem"),
        keyFile: file("leaf.key"),
    };
}

/** Sends the proxy a document over its control socket, as the Agent does; the proxy's answer when it refuses it. */
function putConfig(socketPath: string, document: unknown): Promise<void> {
    const body = JSON.stringify(document);
    return new Promise((resolve, reject) => {
        const sent = request({ socketPath, method: "PUT", path: "/config" }, (response) => {
            let answer = "";
            response.on("data", (chunk) => {
                answer += chunk;
            });
            response.on("end", () =>
                response.statusCode === 200 ? resolve() : reject(new Error(`${response.statusCode}: ${answer}`)),
            );
        });
        sent.on("error", reject);
        sent.end(body);
    });
}

/**
 * Public database access through fastploy-proxy: the control plane's routes for a public PostgreSQL and
 * MariaDB (`publicDatabaseRoutes`, `proxyPlan`), written as the Agent writes the proxy's document, served by the real
 * proxy binary in front of real databases. A PostgreSQL client verifies the Compute's certificate for the database's
 * name and logs in over TLS; an address outside the allow list reaches nothing; a narrowed allow list or public access
 * turned off ends the open connections and closes the port. MariaDB does TLS itself behind the proxy's gate, which
 * refuses a client that would log in in plain text.
 */
describe("public databases through the proxy", () => {
    let directory: string;
    let proxy: ChildProcess;
    let postgres: StartedTestContainer;
    let mariadb: StartedTestContainer;
    let certificate: Awaited<ReturnType<typeof issueCertificate>>;
    let socketPath: string;
    let postgresPort: number;
    let mysqlPort: number;
    let revision = 0;

    beforeAll(async () => {
        // A short path: a unix socket's path holds at most 104 bytes on macOS.
        directory = await mkdtemp(path.join(process.platform === "darwin" ? "/tmp" : tmpdir(), "fp-rt45-"));
        socketPath = path.join(directory, "control.sock");
        const binary = path.join(directory, "fastploy-proxy");
        const [, issued, startedPostgres, startedMariadb] = await Promise.all([
            execFileAsync("go", ["build", "-o", binary, "./cmd/fastploy-proxy"], {
                cwd: path.join(process.cwd(), "proxy"),
                env: { ...process.env, CGO_ENABLED: "0" },
            }),
            issueCertificate(directory),
            new GenericContainer(POSTGRES_IMAGE)
                .withEnvironment({ POSTGRES_USER: "shop", POSTGRES_PASSWORD: PASSWORD, POSTGRES_DB: "shop" })
                .withExposedPorts(5432)
                .withWaitStrategy(Wait.forSuccessfulCommand("pg_isready -h 127.0.0.1 -U shop"))
                .withLabels(testContainerOwnerLabels())
                .start(),
            new GenericContainer(MARIADB_IMAGE)
                .withEnvironment({ MARIADB_ROOT_PASSWORD: PASSWORD, MARIADB_DATABASE: "shop" })
                .withExposedPorts(3306)
                .withWaitStrategy(Wait.forSuccessfulCommand("healthcheck.sh --connect --innodb_initialized"))
                .withLabels(testContainerOwnerLabels())
                .start(),
        ]);
        certificate = issued;
        postgres = startedPostgres;
        mariadb = startedMariadb;
        postgresPort = await freePort();
        mysqlPort = await freePort();
        const [http, https] = [await freePort(), await freePort()];
        proxy = spawn(
            binary,
            [
                ...["-http", `127.0.0.1:${http}`, "-https", `127.0.0.1:${https}`, "-metrics", ""],
                ...["-control", socketPath, "-state", path.join(directory, "proxy.json"), "-tcp-bind", "127.0.0.1"],
            ],
            { stdio: "ignore" },
        );
        await vi.waitFor(() => expect(existsSync(socketPath)).toBe(true), { timeout: 30_000, interval: 100 });
    }, 300_000);

    afterAll(async () => {
        proxy?.kill("SIGTERM");
        await postgres?.stop();
        await mariadb?.stop();
        if (directory) await rm(directory, { recursive: true, force: true });
    });

    /** The two public databases as the control plane reads them: their Replicas are the containers' mapped ports. */
    function databases(allowedAddresses: string[]): PublicDatabaseRoutesSource[] {
        return [
            {
                id: "0a000000-0000-4000-8000-000000000045",
                appType: "POSTGRES",
                publicDomain: ORDERS,
                connectionPooling: false,
                allowedAddresses,
                appPorts: [{ port: postgres.getMappedPort(5432) }],
                publicPorts: [],
                replicas: [{ role: "APP", address: "127.0.0.1", server: "test-bed-1" }],
            },
            {
                id: "0a000000-0000-4000-8000-000000000046",
                appType: "MARIADB",
                publicDomain: SHOP,
                connectionPooling: false,
                allowedAddresses,
                appPorts: [{ port: mariadb.getMappedPort(3306) }],
                publicPorts: [{ port: TLS_GATE_PORT, publicPort: mysqlPort }],
                replicas: [{ role: "APP", address: "127.0.0.1", server: "test-bed-1" }],
            },
        ];
    }

    /**
     * Applies the routes the control plane plans, as the Agent renders `proxy.config` for the proxy: certificate files
     * it wrote, targets with their Server. PostgreSQL's shared port 5432 is a free port here.
     */
    async function apply(routes: PublicDatabaseRoutesSource[]) {
        const { payload } = proxyPlan({
            cloudflareRanges: [],
            blocking: { countries: [], addresses: [] },
            routes: [],
            tcpRoutes: routes.flatMap(publicDatabaseRoutes),
            tellsStopped: true,
            certificates: [
                {
                    id: CERTIFICATE_ID,
                    names: ["*.c1.fastploy.test"],
                    chain: certificate.chain,
                    fingerprint: "f".repeat(64),
                },
            ],
            defaultCertificateId: CERTIFICATE_ID,
            seal: () => "unused",
        });
        await putConfig(socketPath, proxyDocument(payload()));
    }

    function proxyDocument(payload: ProxyConfig) {
        revision += 1;
        return {
            revision: `rt45-${revision}`,
            trustedProxies: { cloudflare: [] },
            certificates: payload.certificates.map(({ id }) => ({
                id,
                certFile: certificate.certFile,
                keyFile: certificate.keyFile,
            })),
            defaultCertificate: payload.defaultCertificate ?? "",
            blocking: { countries: [], addresses: [] },
            routes: [],
            tcpRoutes: payload.tcpRoutes.map((route) => ({
                id: route.id,
                appId: route.app,
                protocol: route.protocol,
                port: route.protocol === "tls" ? postgresPort : route.port,
                host: route.host,
                targets: route.targets.map(({ address, server }) => ({ address, serverId: server })),
                allowedAddresses: route.allowedAddresses,
            })),
        };
    }

    /** A PostgreSQL client as `psql "sslmode=verify-full sslrootcert=ca.pem"` connects: TLS, the name verified. */
    function postgresClient(servername = ORDERS) {
        return new Client({
            host: "127.0.0.1",
            port: postgresPort,
            user: "shop",
            password: PASSWORD,
            database: "shop",
            ssl: { ca: certificate.ca, servername },
            connectionTimeoutMillis: 10_000,
        });
    }

    async function postgresAnswers(client = postgresClient()) {
        await client.connect();
        try {
            const { rows } = await client.query<{ ssl: boolean }>(
                "select ssl from pg_stat_ssl where pid = pg_backend_pid()",
            );
            return rows[0];
        } finally {
            await client.end();
        }
    }

    const mysqlConnection = (ssl: boolean) =>
        mysql.createConnection({
            host: "127.0.0.1",
            port: mysqlPort,
            user: "root",
            password: PASSWORD,
            database: "shop",
            connectTimeout: 10_000,
            // The server's own certificate here: on a Server, the Agent writes the Compute's into its mount.
            ...(ssl ? { ssl: { rejectUnauthorized: false } } : {}),
        });

    it("serves PostgreSQL over TLS with the Compute's certificate for its name, and MariaDB over its own TLS", async () => {
        await apply(databases([]));

        // The proxy terminates TLS: PostgreSQL sees the proxy's plain stream, the client a verified certificate.
        expect(await postgresAnswers()).toEqual({ ssl: false });
        // A name no route serves gets no handshake.
        await expect(postgresAnswers(postgresClient("orders.elsewhere.test"))).rejects.toThrow(/alert/);

        const secured = await mysqlConnection(true);
        const [rows] = await secured.query("show session status like 'Ssl_cipher'");
        expect((rows as { Value: string }[])[0]?.Value).not.toBe("");
        await secured.end();
        await expect(mysqlConnection(false)).rejects.toMatchObject({ errno: 3159 });
    });

    it("refuses an address outside the allow list, ends open connections it narrows out, and closes when off", async () => {
        await apply(databases(["127.0.0.1/32"]));
        const open = postgresClient();
        await open.connect();
        expect((await open.query("select 1 as one")).rows).toEqual([{ one: 1 }]);
        const ended = new Promise((resolve) => open.once("end", resolve));
        open.on("error", () => undefined);

        // Narrowed to addresses this client is not from: within the apply, nothing of it reaches a database.
        await apply(databases([ELSEWHERE]));
        await ended;
        await expect(postgresAnswers()).rejects.toThrow();
        await expect(mysqlConnection(true)).rejects.toThrow();

        // Public access off: the routes leave the document and their ports close.
        await apply([]);
        await expect(postgresAnswers()).rejects.toMatchObject({ code: "ECONNREFUSED" });
        await expect(mysqlConnection(true)).rejects.toMatchObject({ code: "ECONNREFUSED" });
    });
});
