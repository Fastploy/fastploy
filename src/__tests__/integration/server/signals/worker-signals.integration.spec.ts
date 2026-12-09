import { type ChildProcess, spawn } from "node:child_process";
import { createPrismaTestContext } from "@/__tests__/prisma-test.utils";
import { withRestoreLock } from "@/server/backups/restore-execution.utils";
import { closeListenConnection, listenReconnects } from "@/server/signals/notify";
import { rolloutSignal } from "@/server/signals/rollout.signal";
import { KeyedQueue } from "@/server/utils/keyed-queue.utils";
import { WorkerLeadership } from "@/worker/leader";

/**
 * Another process on the same database: a plain Node.js script with its own PostgreSQL connection, which prints a
 * line when it is ready and whatever it receives.
 */
function otherProcess(script: string): { child: ChildProcess; lines: string[]; ready: Promise<void> } {
    const child = spawn(process.execPath, ["-e", `const { Client } = require("pg");\n${script}`], {
        cwd: process.cwd(),
        env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL },
        stdio: ["ignore", "pipe", "inherit"],
    });
    const lines: string[] = [];
    const ready = new Promise<void>((resolve) => {
        child.stdout?.on("data", (chunk: Buffer) => {
            for (const line of chunk.toString().split("\n").filter(Boolean)) {
                lines.push(line);
                if (line === "ready") resolve();
            }
        });
    });
    return { child, lines, ready };
}

/** Ends the backends of this database whose application name is `name`, as a dropped connection would. */
async function terminate(ctx: ReturnType<typeof createPrismaTestContext>, name: string, advisoryLockHolders = false) {
    const lock = advisoryLockHolders
        ? "AND pid IN (SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted)"
        : "";
    await ctx
        .getDataAccess()
        .client.$executeRawUnsafe(
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND application_name = $1 ${lock}`,
            name,
        );
}

describe("signals and locks between processes", () => {
    const ctx = createPrismaTestContext("worker-signals");
    const children: ChildProcess[] = [];
    const leaderships: WorkerLeadership[] = [];
    /** A worker's leadership, which stops after the test even when the test failed, so none holds the lock on. */
    const leadership = (...args: ConstructorParameters<typeof WorkerLeadership>) => {
        const created = new WorkerLeadership(...args);
        leaderships.push(created);
        return created;
    };

    afterEach(async () => {
        for (const child of children.splice(0)) child.kill();
        await Promise.all(leaderships.splice(0).map((created) => created.stop()));
    });
    afterAll(() => closeListenConnection());

    it("delivers a NOTIFY sent through Prisma to a listener on its own connection", async () => {
        const received: unknown[] = [];
        const stop = await rolloutSignal.listen((payload) => void received.push(payload));

        await rolloutSignal.publish({ appId: "app-1", deploymentId: "deployment-1" });

        await vi.waitFor(() => expect(received).toEqual([{ appId: "app-1", deploymentId: "deployment-1" }]));
        await stop();
    });

    it("delivers a NOTIFY from one process to another, both ways", async () => {
        const received: unknown[] = [];
        const stop = await rolloutSignal.listen((payload) => void received.push(payload));
        const sender = otherProcess(`
            const client = new Client({ connectionString: process.env.DATABASE_URL });
            client.connect()
                .then(() => client.query("SELECT pg_notify('fastploy_rollout', $1)", [JSON.stringify({ appId: "app-2", deploymentId: "deployment-2" })]))
                .then(() => { console.log("ready"); return client.end(); });
        `);
        children.push(sender.child);
        // The other process first starts Node.js and connects, which takes seconds on a busy machine.
        await sender.ready;
        await vi.waitFor(() => expect(received).toEqual([{ appId: "app-2", deploymentId: "deployment-2" }]), {
            timeout: 10_000,
        });
        await stop();

        const listener = otherProcess(`
            const client = new Client({ connectionString: process.env.DATABASE_URL });
            client.on("notification", ({ payload }) => { console.log(payload); client.end(); });
            client.connect().then(() => client.query('LISTEN "fastploy_rollout"')).then(() => console.log("ready"));
        `);
        children.push(listener.child);
        await listener.ready;
        await rolloutSignal.publish({ appId: "app-3", deploymentId: "deployment-3" });
        await vi.waitFor(
            () => expect(listener.lines).toContain(JSON.stringify({ appId: "app-3", deploymentId: "deployment-3" })),
            { timeout: 10_000 },
        );
    });

    it("listens again after its connection broke, reads the state again, and counts the reconnect", async () => {
        const received: unknown[] = [];
        const reconnected = vi.fn();
        const stop = await rolloutSignal.listen((payload) => void received.push(payload), reconnected);
        const before = listenReconnects();
        vi.spyOn(console, "warn").mockImplementation(() => undefined);

        await terminate(ctx, "fastploy-listen");

        await vi.waitFor(() => expect(reconnected).toHaveBeenCalledOnce(), { timeout: 10_000 });
        expect(listenReconnects()).toBe(before + 1);
        await rolloutSignal.publish({ appId: "app-4", deploymentId: "deployment-4" });
        await vi.waitFor(() => expect(received).toEqual([{ appId: "app-4", deploymentId: "deployment-4" }]));
        await stop();
    });

    it("makes a Restore step wait while another process holds that Restore", async () => {
        const restoreId = crypto.randomUUID();
        const holder = otherProcess(`
            const client = new Client({ connectionString: process.env.DATABASE_URL });
            client.connect()
                .then(() => client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", ["fastploy:restore:${restoreId}"]))
                .then(() => { console.log("ready"); setTimeout(() => { console.log("releasing"); client.end(); }, 1500); });
        `);
        children.push(holder.child);
        await holder.ready;

        const started = Date.now();
        const order = await withRestoreLock(restoreId, async () => [...holder.lines]);

        expect(order).toEqual(["ready", "releasing"]);
        expect(Date.now() - started).toBeGreaterThanOrEqual(1_000);
        // Another Restore does not wait.
        await expect(withRestoreLock(crypto.randomUUID(), async () => "free")).resolves.toBe("free");
    });

    it("makes a build start wait while another process decides the same build", async () => {
        const turn = "compute-1:abc1234:fingerprint";
        const holder = otherProcess(`
            const client = new Client({ connectionString: process.env.DATABASE_URL });
            client.connect()
                .then(() => client.query("BEGIN"))
                .then(() => client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["fastploy:build-start:${turn}"]))
                .then(() => { console.log("ready"); setTimeout(() => { console.log("releasing"); client.query("COMMIT").then(() => client.end()); }, 1500); });
        `);
        children.push(holder.child);
        await holder.ready;
        const buildStarts = new KeyedQueue("fastploy:build-start");

        const started = Date.now();
        const order = await buildStarts.run(turn, async () => [...holder.lines]);

        expect(order).toEqual(["ready", "releasing"]);
        expect(Date.now() - started).toBeGreaterThanOrEqual(1_000);
        await expect(buildStarts.run("compute-1:other:fingerprint", async () => "free")).resolves.toBe("free");
    });

    it("lets one of two workers lead, and the other take over once the first's connection is gone", async () => {
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        const first = { lead: vi.fn(async () => undefined), stepDown: vi.fn(async () => undefined) };
        const second = { lead: vi.fn(async () => undefined), stepDown: vi.fn(async () => undefined) };
        // The first tries again later than the standby does, so the standby takes the lock the first lost rather
        // than race it: with equal intervals, a standby whose attempt is under way when the lock goes free (a new
        // connection on a busy machine) tries next after the first did.
        const one = leadership(first.lead, first.stepDown, { retryMs: 2_000 });
        const two = leadership(second.lead, second.stepDown, { retryMs: 300 });

        one.start();
        await vi.waitFor(() => expect(first.lead).toHaveBeenCalledOnce());
        two.start();
        // The second keeps trying as a standby and does not lead.
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        expect(second.lead).not.toHaveBeenCalled();
        expect([one.active, two.active]).toEqual([true, false]);

        await terminate(ctx, "fastploy-lock", true);

        await vi.waitFor(() => expect(first.stepDown).toHaveBeenCalledOnce(), { timeout: 15_000 });
        await vi.waitFor(() => expect(second.lead).toHaveBeenCalledOnce(), { timeout: 5_000 });
        expect(two.active).toBe(true);
        // Now the first waits as the standby, past its next attempt.
        await new Promise((resolve) => setTimeout(resolve, 2_500));
        expect(first.lead).toHaveBeenCalledOnce();
        expect(one.active).toBe(false);

        await Promise.all([one.stop(), two.stop()]);
        expect(second.stepDown).toHaveBeenCalledOnce();
    });

    it("hands the lead to the standby when the active worker stops", async () => {
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        const first = { lead: vi.fn(async () => undefined), stepDown: vi.fn(async () => undefined) };
        const second = { lead: vi.fn(async () => undefined), stepDown: vi.fn(async () => undefined) };
        const one = leadership(first.lead, first.stepDown, { retryMs: 300 });
        const two = leadership(second.lead, second.stepDown, { retryMs: 300 });
        one.start();
        await vi.waitFor(() => expect(first.lead).toHaveBeenCalledOnce());
        two.start();

        await one.stop();

        await vi.waitFor(() => expect(second.lead).toHaveBeenCalledOnce(), { timeout: 5_000 });
        await two.stop();
    });
});
