import { createHash } from "node:crypto";
import { ServiceException } from "@/shared/model/service.exception.model";

const mocks = vi.hoisted(() => ({
    accountConnection: vi.fn(),
    accessToken: vi.fn(),
    accountToken: vi.fn(),
    scopedToken: vi.fn(),
    createBucket: vi.fn(),
    tokenId: vi.fn(),
    permissionGroupId: vi.fn(),
    createAccountToken: vi.fn(),
    deleteAccountToken: vi.fn(),
    accountTokens: vi.fn(),
    createdTokenIds: vi.fn(),
    testConnection: vi.fn(),
    save: vi.fn(),
    deleteById: vi.fn(),
    delay: vi.fn(async () => undefined),
}));
vi.mock("node:timers/promises", () => ({ setTimeout: mocks.delay }));
vi.mock("./cloudflare-connection.service", async (importOriginal) => ({
    ...(await importOriginal()),
    default: {
        accountConnection: mocks.accountConnection,
        accessToken: mocks.accessToken,
        accountToken: mocks.accountToken,
        scopedToken: mocks.scopedToken,
    },
}));
vi.mock("../adapters/cloudflare-api.adapter", async (importOriginal) => ({
    ...(await importOriginal()),
    default: {
        createBucket: mocks.createBucket,
        tokenId: mocks.tokenId,
        permissionGroupId: mocks.permissionGroupId,
        createAccountToken: mocks.createAccountToken,
        deleteAccountToken: mocks.deleteAccountToken,
        accountTokens: mocks.accountTokens,
    },
}));
vi.mock("./aws-s3.service", () => ({
    R2_NOT_ENABLED: "R2 is not enabled on this Cloudflare account.",
    default: { testConnection: mocks.testConnection },
}));
vi.mock("./object-storage-connection.service", () => ({
    default: { save: mocks.save, deleteById: mocks.deleteById, createdTokenIds: mocks.createdTokenIds },
}));

import { r2TokenName } from "@/shared/model/cloudflare.model";
import { CloudflareApiError } from "../adapters/cloudflare-api.adapter";
import { CloudflareScopeMissingError } from "./cloudflare-connection.service";
import r2StorageService, { r2SecretKey } from "./r2-storage.service";

const input = { accountId: "a1", bucketName: "acme-backups", name: "R2 acme-backups", token: "t".repeat(40) };
const destination = {
    name: "R2 acme-backups",
    bucketName: "acme-backups",
    endpoint: "https://a1.r2.cloudflarestorage.com",
    region: "auto",
    usePathStyle: true,
};

describe("R2StorageService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        // Only a1 is reached, by connection-1 whose token is access-1.
        const reach = (accountId: string) => {
            if (accountId !== "a1")
                throw new ServiceException("Your Cloudflare connections do not reach that account.");
        };
        mocks.accountConnection.mockImplementation(async (_organizationId: string, accountId: string) => {
            reach(accountId);
            return { id: "connection-1", scopes: ["dns.write"] };
        });
        mocks.accountToken.mockImplementation(async (_organizationId: string, accountId: string) => {
            reach(accountId);
            return "access-1";
        });
        mocks.accessToken.mockResolvedValue("access-1");
        mocks.scopedToken.mockResolvedValue("access-1");
        mocks.permissionGroupId.mockResolvedValue("group-write");
        mocks.createAccountToken.mockResolvedValue({ id: "created-id", value: "created-value" });
        mocks.save.mockResolvedValue({ id: "storage-1" });
        mocks.deleteAccountToken.mockResolvedValue(undefined);
        mocks.accountTokens.mockResolvedValue([]);
        mocks.createdTokenIds.mockResolvedValue(new Set());
    });

    it("derives the S3 secret key as the SHA-256 of the token value, in hex", () => {
        expect(r2SecretKey("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        expect(r2TokenName("acme-backups")).toBe("Fastploy – acme-backups");
    });

    it("creates a bucket in a connected account, accepts one the account already has, and says who makes its key", async () => {
        await expect(r2StorageService.createBucket("org-1", "a1", "acme-backups")).resolves.toEqual({
            keys: "paste",
        });
        expect(mocks.createBucket).toHaveBeenCalledWith("access-1", "a1", "acme-backups");
        // Of two logins reaching the account, one that may create keys answers.
        expect(mocks.accountConnection).toHaveBeenCalledWith("org-1", "a1", "account-api-tokens.write");
        mocks.accountConnection.mockResolvedValueOnce({
            id: "connection-1",
            scopes: ["dns.write", "account-api-tokens.write"],
        });
        mocks.createBucket.mockRejectedValueOnce(
            new ServiceException("Cloudflare request failed: The bucket you tried to create already exists"),
        );
        await expect(r2StorageService.createBucket("org-1", "a1", "acme-backups")).resolves.toEqual({
            keys: "create",
        });
        mocks.createBucket.mockRejectedValueOnce(new ServiceException("Cloudflare request failed: Forbidden"));
        await expect(r2StorageService.createBucket("org-1", "a1", "acme-backups")).rejects.toThrow("Forbidden");
        await expect(r2StorageService.createBucket("org-1", "a2", "acme-backups")).rejects.toThrow(
            "do not reach that account",
        );
    });

    it("says R2 is not enabled on the account, instead of Cloudflare's code for it", async () => {
        mocks.createBucket.mockRejectedValueOnce(
            new CloudflareApiError(403, 10042, "Please enable R2 through the Cloudflare Dashboard."),
        );
        await expect(r2StorageService.createBucket("org-1", "a1", "acme-backups")).rejects.toThrow(
            new ServiceException("R2 is not enabled on this Cloudflare account."),
        );
    });

    it("turns a pasted token into S3 keys and saves the connection once they reach the bucket", async () => {
        mocks.tokenId.mockResolvedValue("token-id");
        mocks.testConnection.mockResolvedValueOnce(undefined);
        await r2StorageService.saveConnection("org-1", input);
        const expected = {
            ...destination,
            accessKeyId: "token-id",
            secretKey: createHash("sha256").update(input.token).digest("hex"),
        };
        expect(mocks.testConnection).toHaveBeenCalledWith(expect.objectContaining(expected));
        expect(mocks.save).toHaveBeenCalledWith("org-1", expected);
        expect(mocks.createAccountToken).not.toHaveBeenCalled();

        mocks.save.mockClear();
        mocks.testConnection.mockRejectedValueOnce(
            new ServiceException("The key cannot write files in acme-backups. Give it read, write and delete access."),
        );
        await expect(r2StorageService.saveConnection("org-1", input)).rejects.toThrow(
            "That token cannot reach acme-backups. Give it Object Read & Write on this bucket and paste it again.",
        );
        mocks.testConnection.mockRejectedValueOnce(new ServiceException("There is no bucket named acme-backups."));
        await expect(r2StorageService.saveConnection("org-1", input)).rejects.toThrow("There is no bucket named");
        expect(mocks.save).not.toHaveBeenCalled();
        await expect(r2StorageService.saveConnection("org-1", { ...input, accountId: "a2" })).rejects.toThrow(
            "do not reach that account",
        );
        expect(mocks.tokenId).toHaveBeenCalledTimes(3);
    });

    it("creates the bucket's own token without a pasted one, and saves its keys marked as created", async () => {
        mocks.testConnection.mockResolvedValueOnce(undefined);
        await r2StorageService.saveConnection("org-1", { ...input, token: undefined });
        expect(mocks.scopedToken).toHaveBeenCalledWith("connection-1", "account-api-tokens.write");
        expect(mocks.permissionGroupId).toHaveBeenCalledWith("access-1", "a1", "Workers R2 Storage Bucket Item Write");
        expect(mocks.createAccountToken).toHaveBeenCalledWith("access-1", "a1", {
            name: "Fastploy – acme-backups",
            permissionGroupId: "group-write",
            resources: { "com.cloudflare.edge.r2.bucket.a1_default_acme-backups": "*" },
        });
        const keys = { ...destination, accessKeyId: "created-id", secretKey: r2SecretKey("created-value") };
        expect(mocks.testConnection).toHaveBeenCalledWith(expect.objectContaining(keys));
        expect(mocks.save).toHaveBeenCalledWith("org-1", keys, "a1");
        expect(mocks.deleteAccountToken).not.toHaveBeenCalled();
    });

    it("waits for a created token to reach R2, and deletes it when it never does", async () => {
        mocks.testConnection
            .mockRejectedValueOnce(new ServiceException("The key cannot read acme-backups."))
            .mockResolvedValueOnce(undefined);
        await r2StorageService.saveConnection("org-1", { ...input, token: undefined });
        expect(mocks.testConnection).toHaveBeenCalledTimes(2);
        expect(mocks.delay).toHaveBeenCalledTimes(1);
        expect(mocks.save).toHaveBeenCalledTimes(1);

        mocks.testConnection.mockReset().mockRejectedValue(new ServiceException("The key cannot read acme-backups."));
        mocks.save.mockClear();
        await expect(r2StorageService.saveConnection("org-1", { ...input, token: undefined })).rejects.toThrow(
            "The key cannot read acme-backups.",
        );
        expect(mocks.testConnection).toHaveBeenCalledTimes(5);
        expect(mocks.save).not.toHaveBeenCalled();
        expect(mocks.deleteAccountToken).toHaveBeenCalledWith("access-1", "a1", "created-id");
    });

    it("asks to reconnect without the scope, and to paste a key when Cloudflare refuses to create one", async () => {
        mocks.scopedToken.mockRejectedValueOnce(new CloudflareScopeMissingError("account-api-tokens.write"));
        await expect(r2StorageService.saveConnection("org-1", { ...input, token: undefined })).rejects.toThrow(
            "Reconnect Cloudflare to allow creating R2 keys.",
        );
        mocks.createAccountToken.mockRejectedValueOnce(
            new CloudflareApiError(403, 9109, "Unauthorized to access requested resource"),
        );
        await expect(r2StorageService.saveConnection("org-1", { ...input, token: undefined })).rejects.toThrow(
            "Fastploy could not create the bucket's key. Paste one instead. Cloudflare request failed (HTTP 403, code 9109): Unauthorized to access requested resource Creating API tokens takes the Super Administrator or API Token Provisioning role in the Cloudflare account.",
        );
        expect(mocks.save).not.toHaveBeenCalled();
    });

    it("deletes the bucket's tokens an earlier attempt left behind, before creating one and after a lost answer", async () => {
        const name = "Fastploy – acme-backups";
        mocks.accountTokens.mockResolvedValue([
            { id: "left-behind", name },
            { id: "in-use", name },
            { id: "other-bucket", name: "Fastploy – other" },
            { id: "persons-own", name: "acme-backups" },
        ]);
        mocks.createdTokenIds.mockResolvedValue(new Set(["in-use"]));
        mocks.testConnection.mockResolvedValueOnce(undefined);
        await r2StorageService.saveConnection("org-1", { ...input, token: undefined });
        expect(mocks.createdTokenIds).toHaveBeenCalledWith("a1");
        expect(mocks.deleteAccountToken.mock.calls).toEqual([["access-1", "a1", "left-behind"]]);

        // Cloudflare may create the token although its answer timed out; it goes without being named.
        mocks.deleteAccountToken.mockClear();
        mocks.createAccountToken.mockRejectedValueOnce(new DOMException("The operation timed out.", "TimeoutError"));
        await expect(r2StorageService.saveConnection("org-1", { ...input, token: undefined })).rejects.toThrow(
            "Fastploy could not create the bucket's key. Paste one instead. The operation timed out.",
        );
        expect(mocks.deleteAccountToken.mock.calls).toEqual([
            ["access-1", "a1", "left-behind"],
            ["access-1", "a1", "left-behind"],
        ]);

        // A list Cloudflare would not give leaves the tokens, and creating goes on.
        mocks.accountTokens.mockRejectedValue(new CloudflareApiError(403, 9109, undefined));
        mocks.testConnection.mockResolvedValueOnce(undefined);
        await expect(r2StorageService.saveConnection("org-1", { ...input, token: undefined })).resolves.toEqual({
            id: "storage-1",
        });
    });

    it("deletes the token it created with the connection, and names one it could not delete", async () => {
        mocks.deleteById.mockResolvedValueOnce({ bucketName: "acme-backups", createdToken: undefined, used: [] });
        await expect(r2StorageService.deleteConnection("org-1", "storage-1")).resolves.toEqual({ warning: null });
        expect(mocks.deleteAccountToken).not.toHaveBeenCalled();

        const createdToken = { accountId: "a1", tokenId: "created-id" };
        mocks.deleteById.mockResolvedValueOnce({ bucketName: "acme-backups", createdToken, used: [] });
        await expect(r2StorageService.deleteConnection("org-1", "storage-1")).resolves.toEqual({ warning: null });
        expect(mocks.deleteAccountToken).toHaveBeenCalledWith("access-1", "a1", "created-id");

        mocks.deleteById.mockResolvedValueOnce({
            bucketName: "acme-backups",
            createdToken: { ...createdToken, accountId: "a2" },
            used: [],
        });
        await expect(r2StorageService.deleteConnection("org-1", "storage-1")).resolves.toEqual({
            warning:
                "Delete the API token “Fastploy – acme-backups” in Cloudflare yourself: Fastploy could not. Your Cloudflare connections do not reach that account.",
        });
    });
});
