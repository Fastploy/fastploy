const mocks = vi.hoisted(() => ({ fetch: vi.fn(), create: vi.fn(), update: vi.fn(), findFirstOrThrow: vi.fn() }));
vi.mock("undici", async (importOriginal) => ({ ...(await importOriginal()), fetch: mocks.fetch }));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            gitConnection: { create: mocks.create, update: mocks.update, findFirstOrThrow: mocks.findFirstOrThrow },
        },
    },
}));

import { CryptoUtils } from "../utils/crypto.utils";
import gitConnectionService from "./git-connection.service";

const answer = (status: number) => new Response(status === 200 ? "{}" : null, { status });
const connection = { name: "Code", provider: "GITLAB" as const, host: "gitlab.example.com", username: "ci" };

describe("GitConnectionService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.create.mockImplementation(async ({ data }) => ({ id: "connection-1", ...data }));
        mocks.update.mockImplementation(async ({ data }) => ({ id: "connection-1", ...data }));
    });

    it("asks GitHub and GitLab whom a token belongs to before saving it", async () => {
        mocks.fetch.mockResolvedValue(answer(200));

        await gitConnectionService.save("org-1", {
            ...connection,
            provider: "GITHUB",
            host: "github.com",
            token: "ghp",
        });
        await gitConnectionService.save("org-1", {
            ...connection,
            provider: "GITHUB",
            host: "git.acme.com",
            token: "e",
        });
        await gitConnectionService.save("org-1", { ...connection, token: "glpat" });

        expect(mocks.fetch.mock.calls.map(([url, init]) => [url, init.headers])).toEqual([
            ["https://api.github.com/user", { authorization: "Bearer ghp", accept: "application/vnd.github+json" }],
            ["https://git.acme.com/api/v3/user", { authorization: "Bearer e", accept: "application/vnd.github+json" }],
            ["https://gitlab.example.com/api/v4/user", { "private-token": "glpat" }],
        ]);
        expect(mocks.fetch.mock.calls[0][1]).toMatchObject({ redirect: "manual" });
        expect(mocks.create).toHaveBeenCalledTimes(3);
    });

    it("refuses a token the provider does not accept, naming the fix, and saves nothing", async () => {
        mocks.fetch.mockResolvedValue(answer(401));
        await expect(gitConnectionService.save("org-1", { ...connection, token: "expired" })).rejects.toThrow(
            "GitLab did not accept this token: it is wrong, expired or revoked. Create a personal, project or group access token with read_repository, and paste it again.",
        );
        await expect(
            gitConnectionService.save("org-1", { ...connection, provider: "GITHUB", host: "github.com", token: "x" }),
        ).rejects.toThrow("GitHub did not accept this token");
        expect(mocks.create).not.toHaveBeenCalled();
    });

    it("says the host is wrong when no GitHub or GitLab answers there, or none answers at all", async () => {
        mocks.fetch.mockResolvedValueOnce(answer(404));
        await expect(gitConnectionService.save("org-1", { ...connection, token: "t" })).rejects.toThrow(
            "gitlab.example.com did not answer as GitLab does (HTTP 404), so the token could not be checked. Check the host and the provider.",
        );
        mocks.fetch.mockResolvedValueOnce(answer(301));
        await expect(gitConnectionService.save("org-1", { ...connection, token: "t" })).rejects.toThrow("HTTP 301");
        mocks.fetch.mockRejectedValueOnce(new TypeError("fetch failed"));
        await expect(gitConnectionService.save("org-1", { ...connection, token: "t" })).rejects.toThrow(
            "gitlab.example.com did not answer, so the token could not be checked. Check the host.",
        );
        expect(mocks.create).not.toHaveBeenCalled();
    });

    it("accepts a token that clones but may not call the API, and checks a kept token again", async () => {
        // A GitLab token with only read_repository gets 403 from the API, and still clones.
        mocks.fetch.mockResolvedValueOnce(answer(403));
        await gitConnectionService.save("org-1", { ...connection, token: "read-only" });
        expect(mocks.create).toHaveBeenCalled();

        mocks.findFirstOrThrow.mockResolvedValue({ ...connection, encryptedToken: CryptoUtils.encrypt("kept") });
        mocks.fetch.mockResolvedValueOnce(answer(200));
        await gitConnectionService.save("org-1", { ...connection, id: "connection-1", name: "Renamed", token: "" });
        expect(mocks.fetch.mock.calls[1][1].headers).toEqual({ "private-token": "kept" });
        expect(mocks.update).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ name: "Renamed" }) }),
        );
    });

    it("asks for the token again when the host changes, and sends the saved one nowhere", async () => {
        mocks.findFirstOrThrow.mockResolvedValue({ ...connection, encryptedToken: CryptoUtils.encrypt("kept") });
        mocks.fetch.mockResolvedValue(answer(200));
        const moved = { ...connection, id: "connection-1", host: "git.example.org" };
        await expect(gitConnectionService.save("org-1", { ...moved, token: "" })).rejects.toMatchObject({
            errors: { token: ["The host changed, so enter a token for it."] },
        });
        expect(mocks.fetch).not.toHaveBeenCalled();
        expect(mocks.update).not.toHaveBeenCalled();
        await gitConnectionService.save("org-1", { ...moved, token: "its-own" });
        expect(mocks.fetch.mock.calls[0][1].headers).toEqual({ "private-token": "its-own" });
    });

    it("saves a generic host's token as it is, since only a repository can check it", async () => {
        await gitConnectionService.save("org-1", { ...connection, provider: "GENERIC", token: "t" });
        await gitConnectionService.save("org-1", { ...connection, provider: "GITLAB", token: "" });
        expect(mocks.fetch).not.toHaveBeenCalled();
        expect(mocks.create).toHaveBeenCalledTimes(2);
    });
});
