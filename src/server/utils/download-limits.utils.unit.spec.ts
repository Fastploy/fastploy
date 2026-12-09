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
    const first = await reserveDownload("/downloads/1");
    const second = await reserveDownload("/downloads/2");
    await expect(reserveDownload("/downloads/3")).rejects.toThrow("Too many");
    first();
    second();
    (await reserveDownload("/downloads/3"))();
});
it("refuses more than eight recent archives and cleans expired archives", async () => {
    mocks.readdir.mockResolvedValue(
        Array.from({ length: 8 }, (_, id) => ({ name: `archive-${id}`, isFile: () => true })),
    );
    await expect(reserveDownload("/downloads/new")).rejects.toThrow("storage is full");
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
