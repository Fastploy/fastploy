const mocks = vi.hoisted(() => ({ mkdir: vi.fn(), readdir: vi.fn(), stat: vi.fn(), unlink: vi.fn() }));
vi.mock("node:fs/promises", () => ({ default: mocks }));
vi.mock("./path.utils", () => ({ PathUtils: { tempVolumeDownloadPath: "/downloads" } }));

import { reserveDownload, reserveDownloadResponse } from "./download-limits.utils";

beforeEach(() => {
    vi.clearAllMocks();
    mocks.readdir.mockResolvedValue([]);
    mocks.stat.mockResolvedValue({ mtimeMs: Date.now() });
});
it("bounds simultaneous staging and releases completed operations", async () => {
    const releases = [];
    for (const id of [1, 2, 3, 4]) releases.push(await reserveDownload(`/downloads/${id}`));
    await expect(reserveDownload("/downloads/5")).rejects.toThrow("Too many");
    for (const release of releases) release();
    (await reserveDownload("/downloads/5"))();
});
it("refuses more than eight recent archives and cleans expired archives", async () => {
    mocks.readdir.mockResolvedValue(
        Array.from({ length: 8 }, (_, id) => ({ name: `archive-${id}`, isFile: () => true })),
    );
    await expect(reserveDownload("/downloads/new")).rejects.toThrow("storage is full");
    // Why a download failed takes no room.
    mocks.readdir.mockResolvedValueOnce(
        Array.from({ length: 8 }, (_, id) => ({ name: `archive-${id}.failed`, isFile: () => true })),
    );
    (await reserveDownload("/downloads/new"))();
    mocks.stat.mockResolvedValue({ mtimeMs: 0 });
    mocks.unlink.mockResolvedValue(undefined);
    (await reserveDownload("/downloads/new"))();
    expect(mocks.unlink).toHaveBeenCalledTimes(8);
});
it("bounds responses globally and per user while permitting retries after close", () => {
    const releases = [reserveDownloadResponse("user"), reserveDownloadResponse("user")];
    expect(() => reserveDownloadResponse("user")).toThrow();
    for (let index = 0; index < 6; index++) releases.push(reserveDownloadResponse(`user-${index}`));
    expect(() => reserveDownloadResponse("last")).toThrow();
    releases.forEach((release) => {
        release();
        release();
    });
    reserveDownloadResponse("last")();
});
