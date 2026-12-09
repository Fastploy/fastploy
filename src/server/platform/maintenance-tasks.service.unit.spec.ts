import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const mocks = vi.hoisted(() => ({ tempRoot: "/unused" }));
vi.mock("@/server/utils/path.utils", () => ({
    PathUtils: {
        get tempDataRoot() {
            return mocks.tempRoot;
        },
    },
}));

import maintenanceTasksService from "./maintenance-tasks.service";

it("deletes daily only the temporary files no operation has touched for a day", async () => {
    mocks.tempRoot = await mkdtemp(path.join(tmpdir(), "maintenance-"));
    onTestFinished(() => rm(mocks.tempRoot, { recursive: true, force: true }));
    const now = Date.now();
    /** A file an operation wrote `ageHours` ago, in its own entry of a folder of the temporary root. */
    const written = async (name: string, ageHours: number) => {
        const file = path.join(mocks.tempRoot, name);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, "");
        const changed = new Date(now - ageHours * 3_600_000);
        await utimes(file, changed, changed);
        if (path.dirname(name).includes("/")) await utimes(path.dirname(file), changed, changed);
    };
    // A checkout a build reads right now, and the SSH key it opens next.
    await written("git/app-web/HEAD", 0);
    await written("git-ssh/app-web/id_ed25519", 1);
    // What a control plane that stopped mid-operation left behind.
    await written("git-ssh/app-gone/id_ed25519", 25);
    await written("volume-downloads/volume-1.tar.gz", 30);
    const left = async () => (await readdir(mocks.tempRoot, { recursive: true })).sort();

    await maintenanceTasksService.deleteTempFiles(24 * 3_600_000);
    expect(await left()).toEqual([
        "git",
        "git-ssh",
        "git-ssh/app-web",
        "git-ssh/app-web/id_ed25519",
        "git/app-web",
        "git/app-web/HEAD",
        "volume-downloads",
    ]);

    // The operator's cleanup deletes them all.
    await maintenanceTasksService.deleteTempFiles();
    expect(await left()).toEqual(["git", "git-ssh", "volume-downloads"]);
});
