import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const cloudflare = vi.hoisted(() => ({ ranges: { ipv4: ["127.0.0.0/8"], ipv6: [] as string[] } }));
// Requests from this machine come "from Cloudflare" while the ranges name loopback, and directly once they do not.
vi.mock("@/server/utils/cloudflare-ips.utils", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    currentCloudflareRanges: () => cloudflare.ranges,
    controlPlaneAddress: () => "203.0.113.200",
}));

import { testServerIdentity } from "@/__tests__/agent-identity-test.utils";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import { verifyRouteAccess } from "@/api/raw/route-auth";
import dataAccess from "@/server/adapters/db.client";
import appService from "@/server/apps/app.service";
import ipCountryService from "@/server/compute/ip-country.service";
import trafficBlockingService from "@/server/compute/traffic-blocking.service";
import certificateService from "@/server/domains/certificate.service";
import { withRouteAccessToken } from "@/server/domains/route-access.utils";
import proxyConfigService from "@/server/runtime/proxy-config.service";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import { required } from "@/shared/utils/required.utils";

const execFileAsync = promisify(execFile);
const PASSWORD_HOST = "protected.example.test";
const TEAM_HOST = "team.example.test";
type Answer = { status: number; location?: string; cookie?: string; body: string };

/** A port nothing listens on now, for the proxy's own listeners. */
async function freePort() {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise((resolve) => server.close(resolve));
    return port;
}

async function listen(server: http.Server) {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return (server.address() as AddressInfo).port;
}

/**
 * Protection and Traffic blocking as visitors meet them: the control plane renders each Server's
 * `proxy.config` from PostgreSQL, the Go Agent's own proxy.config work renders and pushes it to a real
 * fastploy-proxy, and every request goes through that proxy over HTTPS with the App's hostname. Team login asks a
 * stand-in control plane on this machine, which answers with the real verify route.
 */
describe("App protection and Traffic blocking through fastploy-proxy", () => {
    createPrismaTestContext("app-protection");
    const identity = testServerIdentity();
    let work: string;
    let proxy: ChildProcess;
    let proxyLog = "";
    let ports: { http: number; https: number; metrics: number };
    let controlPlane: http.Server;
    let backend: http.Server;
    let backendPort: number;

    beforeAll(async () => {
        work = await mkdtemp(path.join(os.tmpdir(), "fp-protect-"));
        await Promise.all([
            execFileAsync("go", ["build", "-o", path.join(work, "fastploy-proxy"), "./cmd/fastploy-proxy"], {
                cwd: path.join(process.cwd(), "proxy"),
            }),
            execFileAsync("go", ["test", "-c", "-o", path.join(work, "proxy.test"), "./internal/proxy"], {
                cwd: path.join(process.cwd(), "agent"),
            }),
            execFileAsync(
                "openssl",
                [
                    "req",
                    "-x509",
                    "-newkey",
                    "rsa:2048",
                    "-nodes",
                    "-subj",
                    `/CN=${PASSWORD_HOST}`,
                    "-addext",
                    `subjectAltName=DNS:${PASSWORD_HOST},DNS:${TEAM_HOST}`,
                    "-days",
                    "1",
                    "-keyout",
                    path.join(work, "key.pem"),
                    "-out",
                    path.join(work, "cert.pem"),
                ],
                { cwd: work },
            ),
        ]);

        // The App: it answers with what it was asked.
        backend = http.createServer((request, response) => {
            response.writeHead(200, { "content-type": "text/plain" });
            response.end(`app ${request.url}`);
        });
        backendPort = await listen(backend);

        // The stand-in control plane serves the real verify route.
        controlPlane = http.createServer((request, response) => {
            const headers = new Headers();
            for (const [name, value] of Object.entries(request.headers))
                if (typeof value === "string") headers.set(name, value);
            const answer = verifyRouteAccess(new Request(`http://control-plane${request.url}`, { headers }));
            response.writeHead(answer.status, Object.fromEntries(answer.headers));
            response.end();
        });
        const controlPlanePort = await listen(controlPlane);
        vi.stubEnv("PUBLIC_URL", `http://127.0.0.1:${controlPlanePort}`);
        vi.stubEnv("BETTER_AUTH_SECRET", "app-protection-integration-secret");

        ports = { http: await freePort(), https: await freePort(), metrics: await freePort() };
        proxy = spawn(
            path.join(work, "fastploy-proxy"),
            [
                `-http=127.0.0.1:${ports.http}`,
                `-https=127.0.0.1:${ports.https}`,
                `-metrics=127.0.0.1:${ports.metrics}`,
                `-control=${path.join(work, "c.sock")}`,
                `-state=${path.join(work, "proxy.json")}`,
            ],
            { stdio: ["ignore", "pipe", "pipe"] },
        );
        // Ready once it says so; the hook's timeout bounds the wait.
        await new Promise<void>((resolve, reject) => {
            const read = (chunk: Buffer) => {
                proxyLog += chunk;
                if (proxyLog.includes('"msg":"Proxy started"')) resolve();
            };
            proxy.stdout?.on("data", read);
            proxy.stderr?.on("data", read);
            proxy.on("exit", (code) => reject(new Error(`fastploy-proxy exited with ${code}:\n${proxyLog}`)));
        });
    }, 300_000);

    beforeEach(() => {
        cloudflare.ranges = { ipv4: ["127.0.0.0/8"], ipv6: [] };
    });

    afterAll(async () => {
        proxy?.kill("SIGTERM");
        backend?.close();
        controlPlane?.close();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        if (work) await rm(work, { recursive: true, force: true });
    });

    /** A Compute with one Server that serves web traffic, and an App on it with one hostname and a ready Replica. */
    async function protectedApp(hostname: string) {
        const { organization, compute } = await createTestOrganizationAndCompute("protection");
        const { project, environment } = await createTestProjectAndEnvironment(
            "protection",
            organization.id,
            compute.id,
        );
        await dataAccess.client.compute.update({ where: { id: compute.id }, data: { generation: 2 } });
        const server = await dataAccess.client.computeNode.create({
            data: {
                computeId: compute.id,
                name: "test-bed-1",
                generation: 2,
                identityPublicKey: identity.identityKey,
                status: "ACTIVE",
                observedPublicIpv4: "203.0.113.10",
                sealingPublicKey: identity.sealingKey,
                roles: ["general", "ingress"],
            },
        });
        const app = await dataAccess.client.app.create({
            data: {
                name: "protected",
                projectId: project.id,
                environmentId: environment.id,
                sourceType: "CONTAINER",
                containerImageSource: "nginx:1.27-alpine",
                appPorts: { create: { port: backendPort } },
            },
        });
        await dataAccess.client.appDomain.create({ data: { appId: app.id, hostname, port: backendPort } });
        await dataAccess.client.replica.create({
            data: {
                id: crypto.randomUUID(),
                appId: app.id,
                environmentId: environment.id,
                serverId: server.id,
                phase: "RUNNING",
                ready: true,
                address: "127.0.0.1",
            },
        });
        const [chain, key] = await Promise.all([
            readFile(path.join(work, "cert.pem"), "utf8"),
            readFile(path.join(work, "key.pem"), "utf8"),
        ]);
        vi.spyOn(certificateService, "issuedFor").mockResolvedValue([
            {
                id: crypto.randomUUID(),
                names: [PASSWORD_HOST, TEAM_HOST],
                chain,
                fingerprint: "f".repeat(64),
                encryptedKey: CryptoUtils.encrypt(key),
                computeWide: true,
            },
        ]);
        return { app, server, compute };
    }

    /**
     * What the Server fetches next, applied the Agent's way: the control plane's document for the Server, its keys
     * opened with the Server's sealing key, through the Go Agent's proxy.config work to the running proxy.
     */
    async function apply(server: { id: string }, now = new Date()) {
        const row = await dataAccess.client.computeNode.findUniqueOrThrow({ where: { id: server.id } });
        const plan = required(await proxyConfigService.desiredFor(row, now));
        const config = {
            ...plan.payload(),
            certificates: plan.payload().certificates.map((certificate) => ({
                ...certificate,
                sealedKey: identity.open(Buffer.from(certificate.sealedKey, "base64")).toString("base64"),
            })),
        };
        const document = path.join(work, "document.json");
        await writeFile(
            document,
            JSON.stringify({ revision: plan.revision, config, socket: path.join(work, "c.sock"), directory: work }),
        );
        const test = "TestContractAppliesTheControlPlaneDocument";
        const { stdout } = await execFileAsync(
            path.join(work, "proxy.test"),
            ["-test.run", `^${test}$`, "-test.v", "-test.count=1"],
            { env: { ...process.env, FASTPLOY_CONTRACT_PROXY_DOCUMENT: document } },
        ).catch((error: { stdout?: string; message: string }) => {
            throw new Error(`${test} failed:\n${error.stdout ?? error.message}\n${proxyLog}`);
        });
        expect(stdout).toContain(`--- PASS: ${test} `);
        return plan;
    }

    /** One request to the hostname through the proxy, as a browser sends it: HTTPS unless `plain`. */
    function request(
        host: string,
        pathname = "/",
        headers: Record<string, string> = {},
        { plain = false } = {},
    ): Promise<Answer> {
        return new Promise((resolve, reject) => {
            const options = {
                host: "127.0.0.1",
                port: plain ? ports.http : ports.https,
                path: pathname,
                headers: { host, ...headers },
                agent: false as const,
                timeout: 15_000,
            };
            const answer = (response: http.IncomingMessage) => {
                let body = "";
                response.setEncoding("utf8");
                response.on("data", (chunk: string) => {
                    body += chunk;
                });
                response.on("end", () =>
                    resolve({
                        status: response.statusCode ?? 0,
                        location: response.headers.location,
                        cookie: response.headers["set-cookie"]?.[0],
                        body,
                    }),
                );
            };
            const sent = plain
                ? http.request(options, answer)
                : https.request({ ...options, servername: host, rejectUnauthorized: false }, answer);
            sent.on("timeout", () => sent.destroy(new Error("fastploy-proxy did not answer")));
            sent.on("error", reject);
            sent.end();
        });
    }

    function metrics() {
        return fetch(`http://127.0.0.1:${ports.metrics}/metrics`).then((response) => response.text());
    }

    const basic = (username: string, password: string) => ({
        authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
    });

    it("asks for one of the App's logins, sent only as bcrypt hashes, and applies each change without a deploy", async () => {
        const { app, server } = await protectedApp(PASSWORD_HOST);
        await apply(server);
        expect((await request(PASSWORD_HOST)).status).toBe(200);

        await appService.save({ id: app.id, protection: "PASSWORD" });
        const login = await appService.saveBasicAuth({ appId: app.id, username: "alice", password: "wonderland" });
        await appService.applyAccess(app.id);
        const plan = await apply(server);
        // The password never reaches the Server, only its hash.
        expect(JSON.stringify(plan.payload())).not.toContain("wonderland");
        expect(plan.payload().routes[0]?.protection).toMatchObject({
            kind: "password",
            logins: [{ username: "alice", passwordHash: expect.stringMatching(/^\$2b\$10\$/) }],
        });

        const prompt = await request(PASSWORD_HOST);
        expect(prompt.status).toBe(401);
        expect(prompt.body).not.toContain("app /");
        expect((await request(PASSWORD_HOST, "/", basic("alice", "wrong"))).status).toBe(401);
        expect((await request(PASSWORD_HOST, "/", basic("mallory", "wonderland"))).status).toBe(401);
        expect(await request(PASSWORD_HOST, "/orders", basic("alice", "wonderland"))).toMatchObject({
            status: 200,
            body: "app /orders",
        });
        // Plain HTTP only redirects, so a browser never sends the password in clear text.
        expect((await request(PASSWORD_HOST, "/", basic("alice", "wonderland"), { plain: true })).status).toBe(301);

        // A new password replaces the old one at once, though the old one passed a moment ago.
        await appService.saveBasicAuth({ id: login.id, appId: app.id, username: "alice", password: "looking-glass" });
        await apply(server);
        expect((await request(PASSWORD_HOST, "/", basic("alice", "wonderland"))).status).toBe(401);
        expect((await request(PASSWORD_HOST, "/", basic("alice", "looking-glass"))).status).toBe(200);

        // Without any login, nobody gets in.
        await appService.deleteBasicAuthById(login.id);
        await apply(server);
        expect((await request(PASSWORD_HOST, "/", basic("alice", "looking-glass"))).status).toBe(401);

        await appService.save({ id: app.id, protection: "NONE" });
        await apply(server);
        expect((await request(PASSWORD_HOST)).status).toBe(200);
    }, 120_000);

    it("lets through only team members with the App's cookie for this hostname, and redirects nowhere else", async () => {
        const { app, server } = await protectedApp(TEAM_HOST);
        await appService.save({ id: app.id, protection: "TEAM" });
        await apply(server);

        // Without a login, to team login on the control plane, coming back to the address asked for.
        const signIn = await request(TEAM_HOST, "/docs?page=2", { cookie: "app_session=private" });
        expect(signIn.status).toBe(302);
        expect(signIn.location).toBe(
            `${process.env.PUBLIC_URL}/route-auth?${new URLSearchParams({ app: app.id, return: `https://${TEAM_HOST}/docs?page=2` })}`,
        );

        // The hand-off the control plane adds after sign-in is swapped for a cookie of this hostname alone.
        const handOff = new URL(
            withRouteAccessToken(new URL(`https://${TEAM_HOST}/docs?page=2`), {
                app: app.id,
                host: TEAM_HOST,
                user: "user-1",
            }),
        );
        const back = await request(TEAM_HOST, `${handOff.pathname}${handOff.search}`);
        expect(back).toMatchObject({ status: 302, location: `https://${TEAM_HOST}/docs?page=2` });
        expect(back.cookie).toMatch(new RegExp(`^__Host-fastploy-${app.id}=[^;]+; Path=/; .*Secure; HttpOnly`));
        expect(back.cookie).not.toMatch(/Domain=/i);
        const cookie = back.cookie?.split(";")[0] ?? "";

        expect(await request(TEAM_HOST, "/docs?page=2", { cookie })).toMatchObject({
            status: 200,
            body: "app /docs?page=2",
        });
        // A forged cookie, or one signed for another hostname, gets nowhere.
        expect((await request(TEAM_HOST, "/", { cookie: cookie.replace(/.$/, "x") })).status).toBe(302);
        const elsewhere = new URL(
            withRouteAccessToken(new URL("https://other.example.test/"), {
                app: app.id,
                host: "other.example.test",
                user: "user-1",
            }),
        );
        expect((await request(TEAM_HOST, `/${elsewhere.search}`)).location).toMatch(/\/route-auth\?/);

        // Back to public, without a deploy.
        await appService.save({ id: app.id, protection: "NONE" });
        await apply(server);
        expect((await request(TEAM_HOST)).status).toBe(200);
    }, 120_000);

    it("refuses visitors Cloudflare forwards from a blocked country or range on HTTPS, and leaves direct ones to the firewall", async () => {
        vi.spyOn(ipCountryService, "ranges").mockResolvedValue({
            sha256: "dataset-1",
            month: "2026-12",
            countries: new Map([["KP", "175.45.176.0-175.45.179.255"]]),
        });
        vi.spyOn(ipCountryService, "currentSha256").mockResolvedValue("dataset-1");
        vi.spyOn(ipCountryService, "currentMonth").mockResolvedValue("2026-12");
        const { server, compute } = await protectedApp(PASSWORD_HOST);
        await trafficBlockingService.setCountries(compute.id, ["KP"]);
        await trafficBlockingService.addAddress(compute.id, { address: "198.51.100.0/24", expiry: "NEVER" });
        await trafficBlockingService.addAddress(compute.id, { address: "192.0.2.7", expiry: "HOUR" });
        await apply(server);
        const blockedBefore = blockedRequests(await metrics());

        expect((await request(PASSWORD_HOST, "/", { "cf-ipcountry": "kp" })).status).toBe(403);
        expect((await request(PASSWORD_HOST, "/", { "cf-connecting-ip": "198.51.100.23" })).status).toBe(403);
        expect((await request(PASSWORD_HOST, "/", { "cf-connecting-ip": "192.0.2.7" })).status).toBe(403);
        // Before routing: a hostname nothing serves is refused the same.
        expect((await request("nothing.example.test", "/", { "cf-ipcountry": "KP" })).status).toBe(403);
        expect(
            (await request(PASSWORD_HOST, "/", { "cf-ipcountry": "DE", "cf-connecting-ip": "203.0.113.1" })).status,
        ).toBe(200);
        // Port 80 only redirects to HTTPS, so certificate checks through Cloudflare still pass.
        expect((await request(PASSWORD_HOST, "/", { "cf-ipcountry": "KP" }, { plain: true })).status).toBe(301);
        expect(blockedRequests(await metrics()) - blockedBefore).toBe(4);

        // The address that expires in an hour leaves with the maintenance pass's next document.
        await apply(server, new Date(Date.now() + 2 * 60 * 60_000));
        expect((await request(PASSWORD_HOST, "/", { "cf-connecting-ip": "192.0.2.7" })).status).toBe(200);

        // A direct visitor is the firewall's: a spoofed Cf-Ipcountry is never read.
        cloudflare.ranges = { ipv4: ["173.245.48.0/20"], ipv6: [] };
        await apply(server);
        expect(
            (await request(PASSWORD_HOST, "/", { "cf-ipcountry": "KP", "cf-connecting-ip": "198.51.100.23" })).status,
        ).toBe(200);
    }, 120_000);
});

function blockedRequests(metrics: string) {
    return Number(/^fastploy_proxy_http_blocked_requests_total (\d+)/m.exec(metrics)?.[1] ?? 0);
}
