import { Readable } from "node:stream";

const mocks = vi.hoisted(() => ({ verify: vi.fn(), read: vi.fn(), stat: vi.fn() }));
vi.mock("@/server/platform/download-ticket.service", () => ({ default: { verify: mocks.verify } }));
vi.mock("node:fs/promises", () => ({ default: { stat: mocks.stat } }));
vi.mock("node:fs", () => ({
    createReadStream: mocks.read,
    default: { createReadStream: mocks.read, promises: { stat: mocks.stat } },
}));
vi.mock("@/server/utils/path.utils", () => ({ PathUtils: { tempVolumeDownloadPath: "/exports" } }));

import { runRoute } from "./raw-test.utils";
import { volumeDataDownloadRoute } from "./volume-data-download.routes";

const GET = (ticket: string) =>
    runRoute(
        volumeDataDownloadRoute,
        { userId: "platform-owner" },
        { request: new Request(`https://fastploy.test/api/volume-data-download?ticket=${ticket}`), query: { ticket } },
    );

beforeEach(() => {
    vi.resetAllMocks();
    mocks.verify.mockReturnValue("export.tar.gz");
    mocks.read.mockImplementation(() => Readable.from([Buffer.from("archive")]));
    mocks.stat.mockResolvedValue({ size: 7, isFile: () => true });
});
it("allows a ticket's authenticated owner to download without tenant membership", async () => {
    const response = await GET("signed");
    expect(response.status).toBe(200);
    expect(mocks.verify).toHaveBeenCalledWith("platform-owner", "signed");
    expect(await response.text()).toBe("archive");
    expect(mocks.read).toHaveBeenCalledWith(
        "/exports/export.tar.gz",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
});
it("answers not found for a ticket that does not belong to the current identity", async () => {
    mocks.verify.mockReturnValueOnce(null);
    const response = await GET("foreign");
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("Download not found.");
    expect(mocks.read).not.toHaveBeenCalled();
});

it("rejects oversized files before opening a stream", async () => {
    mocks.stat.mockResolvedValue({ size: 2 ** 31, isFile: () => true });
    expect((await GET("signed")).status).toBe(404);
    expect(mocks.read).not.toHaveBeenCalled();
});

it("names a returned Volume copy's image as such, and the archive of a path as before", async () => {
    expect((await GET("signed")).headers.get("content-disposition")).toBe('attachment; filename="volume-data.tar.gz"');
    mocks.verify.mockReturnValue("copy.img.gz");
    const response = await GET("signed");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="volume-copy.img.gz"');
    mocks.verify.mockReturnValue("copy.img");
    expect((await GET("signed")).status).toBe(404);
});
