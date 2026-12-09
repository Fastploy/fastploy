import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LIVENESS_FILE, markAlive } from "./liveness";

describe("the worker's liveness file", () => {
    it("lives in the temporary directory, where the container's health check reads it", () => {
        expect(LIVENESS_FILE).toBe(path.join(tmpdir(), "fastploy-worker-alive"));
    });

    it("records when the worker last heard from PostgreSQL", async () => {
        const directory = await mkdtemp(path.join(tmpdir(), "liveness-"));
        onTestFinished(() => rm(directory, { recursive: true, force: true }));
        const file = path.join(directory, "alive");

        await markAlive(file);

        expect(Date.now() - Date.parse(await readFile(file, "utf8"))).toBeLessThan(5_000);
    });

    it("never fails the worker when the file cannot be written", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

        await expect(markAlive(path.join(tmpdir(), "no-such-directory", "alive"))).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalledWith("[Worker] Could not record that the worker is alive.", expect.any(Error));
    });
});
