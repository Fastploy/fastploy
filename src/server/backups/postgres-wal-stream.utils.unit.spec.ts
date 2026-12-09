import {
    WAL_STREAM_CLAIM,
    walGenerationPrefix,
    walSlotName,
    walStreamBundle,
    walStreamConfigHash,
    walStreamSpec,
} from "./postgres-wal-stream.utils";

describe("a WAL stream's spec", () => {
    beforeEach(() => vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", `runner@sha256:${"a".repeat(64)}`));
    afterEach(() => vi.unstubAllEnvs());

    it("runs the runner as its own user on its sealed spec, healthy while it writes its spool's health file", () => {
        const spec = walStreamSpec();
        expect(spec).toMatchObject({
            image: `runner@sha256:${"a".repeat(64)}`,
            args: ["--spec", "/run/fastploy/spec.json"],
            user: { uid: 65_532, gid: 65_532 },
            stopSignal: "SIGTERM",
        });
        expect(spec.resources.cpuReservationMillis).toBe(WAL_STREAM_CLAIM.cpuMillis);
        expect(spec.readiness?.command?.join(" ")).toContain("/wal/queue/.health");
    });

    it("seals the runner's spec readable by its user alone, and changes its hash with the spec", () => {
        const bundle = walStreamBundle({ wal: { generation: 1 } });
        expect(bundle.files).toEqual([
            {
                path: "/run/fastploy/spec.json",
                mode: 0o400,
                content: Buffer.from(JSON.stringify({ wal: { generation: 1 } })).toString("base64"),
            },
        ]);
        const runtime = walStreamSpec();
        expect(walStreamConfigHash(runtime, { wal: { generation: 1 } })).toBe(
            walStreamConfigHash(runtime, { wal: { generation: 1 } }),
        );
        expect(walStreamConfigHash(runtime, { wal: { generation: 2 } })).not.toBe(
            walStreamConfigHash(runtime, { wal: { generation: 1 } }),
        );
    });

    it("names the policy's slot and each generation's WAL", () => {
        expect(walSlotName("11111111-1111-4111-8111-111111111111")).toBe("fp_wal_11111111111141118111111111111111");
        expect(walGenerationPrefix("organizations/o/backup-policies/p/runs/wal", 3)).toBe(
            "organizations/o/backup-policies/p/runs/wal/3",
        );
    });
});
