import fs from "node:fs/promises";
import path from "node:path";
import { mockPathUtilsForTests } from "@/__tests__/path-test.utils";
import { PathUtils } from "@/server/utils/path.utils";

const mocks = vi.hoisted(() => ({ verify: vi.fn() }));
vi.mock("@/server/platform/download-ticket.service", () => ({ default: { verify: mocks.verify } }));

import { runRoute } from "./raw-test.utils";
import { volumeDataDownloadRoute } from "./volume-data-download.routes";

mockPathUtilsForTests();
const fileOf = (name: string) => path.join(PathUtils.tempVolumeDownloadPath, name);
const GET = (ticket: string, headers: Record<string, string> = {}) =>
    runRoute(
        volumeDataDownloadRoute,
        { userId: "platform-owner" },
        {
            request: new Request(`https://fastploy.test/api/volume-data-download?ticket=${ticket}`, { headers }),
            query: { ticket },
        },
    );

beforeEach(async () => {
    vi.resetAllMocks();
    mocks.verify.mockReturnValue("export.tar.gz");
    await fs.mkdir(PathUtils.tempVolumeDownloadPath, { recursive: true });
    await fs.writeFile(fileOf("export.tar.gz"), "0123456789");
    await fs.writeFile(fileOf("copy.img.gz"), "image");
});

it("allows a ticket's authenticated owner to download without tenant membership", async () => {
    const response = await GET("signed");
    expect(response.status).toBe(200);
    expect(mocks.verify).toHaveBeenCalledWith("platform-owner", "signed");
    expect(response.headers.get("content-length")).toBe("10");
    expect(await response.text()).toBe("0123456789");
});

it("goes on where a broken transfer stopped, as long as it is the same file", async () => {
    const whole = await GET("signed");
    expect(whole.headers.get("accept-ranges")).toBe("bytes");
    const etag = whole.headers.get("etag") ?? "";
    await whole.body?.cancel();

    const rest = await GET("signed", { Range: "bytes=4-", "If-Range": etag });
    expect(rest.status).toBe(206);
    expect(rest.headers.get("content-range")).toBe("bytes 4-9/10");
    expect(rest.headers.get("content-length")).toBe("6");
    expect(await rest.text()).toBe("456789");

    const another = await GET("signed", { Range: "bytes=4-", "If-Range": '"another"' });
    expect(another.status).toBe(200);
    expect(await another.text()).toBe("0123456789");

    const past = await GET("signed", { Range: "bytes=10-" });
    expect(past.status).toBe(416);
    expect(past.headers.get("content-range")).toBe("bytes */10");
});

it("keeps a file someone asks for, so the rest of it can follow", async () => {
    const longAgo = new Date(Date.now() - 14 * 60_000);
    await fs.utimes(fileOf("export.tar.gz"), longAgo, longAgo);
    await (await GET("signed")).text();
    expect((await fs.stat(fileOf("export.tar.gz"))).mtimeMs).toBeGreaterThan(longAgo.getTime() + 60_000);
});

it("says a download expired, for a ticket of someone else and for a file that is gone", async () => {
    const expired = "This download expired. Prepare it again in the App's Storage settings.";
    mocks.verify.mockReturnValueOnce(null);
    const foreign = await GET("foreign");
    expect(foreign.status).toBe(404);
    expect(await foreign.text()).toBe(expired);
    mocks.verify.mockReturnValueOnce("gone.tar.gz");
    const gone = await GET("signed");
    expect(gone.status).toBe(404);
    expect(await gone.text()).toBe(expired);
});

it("sends no file above the download limit", async () => {
    await fs.truncate(fileOf("export.tar.gz"), 2 ** 31);
    expect((await GET("signed")).status).toBe(404);
});

it("says that a person already runs as many downloads as they can", async () => {
    // Larger than what waits for a reader, so both stay open.
    await fs.truncate(fileOf("export.tar.gz"), 2 ** 20);
    const open = [await GET("signed"), await GET("signed")];
    const third = await GET("signed");
    expect(third.status).toBe(429);
    expect(await third.text()).toBe("Too many downloads run at once. Wait until one ends, then open this link again.");
    await Promise.all(open.map((response) => response.text()));
    await vi.waitFor(async () => {
        const next = await GET("signed");
        await next.text();
        expect(next.status).toBe(200);
    });
});

it("names a returned Volume copy's image as such, and the archive of a path as before", async () => {
    const archive = await GET("signed");
    expect(archive.headers.get("content-disposition")).toBe('attachment; filename="volume-data.tar.gz"');
    await archive.text();
    mocks.verify.mockReturnValue("copy.img.gz");
    const copy = await GET("signed");
    expect(copy.status).toBe(200);
    expect(copy.headers.get("content-disposition")).toBe('attachment; filename="volume-copy.img.gz"');
    await copy.text();
    mocks.verify.mockReturnValue("copy.img");
    expect((await GET("signed")).status).toBe(404);
});
