import { Prisma } from "@prisma/client";

const mocks = vi.hoisted(() => ({
    find: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
    create: vi.fn(),
    encrypt: vi.fn(),
    credentials: vi.fn(),
    findMany: vi.fn(),
    available: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            objectStorageConnection: {
                findFirstOrThrow: mocks.find,
                findFirst: mocks.findFirst,
                findUniqueOrThrow: mocks.findUnique,
                update: mocks.update,
                create: mocks.create,
                findMany: mocks.findMany,
            },
        },
    },
}));
vi.mock("./fastploy-backups.service", () => ({
    FASTPLOY_BACKUPS_NAME: "Fastploy Backups",
    default: { credentials: mocks.credentials, ensure: vi.fn(), available: mocks.available },
}));
vi.mock("../utils/crypto.utils", async (importOriginal) => {
    const { CryptoUtils } = await importOriginal<typeof import("../utils/crypto.utils")>();
    return { CryptoUtils: { ...CryptoUtils, encrypt: mocks.encrypt } };
});

import { ServiceException } from "@/shared/model/service.exception.model";
import objectStorageConnectionService from "./object-storage-connection.service";

describe("Storage Connection destination identity", () => {
    const connection = {
        id: "storage-1",
        organizationId: "organization-1",
        name: "Backups",
        accessKeyId: "",
        secretKey: "",
        endpoint: "https://storage.example.com",
        bucketName: "backups",
        region: "auto",
        usePathStyle: true,
        storageClass: "STANDARD",
        encryptedAccessKeyId: "old-access",
        encryptedSecretKey: "old-secret",
    };
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.find.mockResolvedValue(connection);
        mocks.encrypt.mockImplementation((value) => `encrypted:${value}`);
        mocks.update.mockImplementation(async ({ data }) => data);
    });
    it.each([
        { endpoint: "https://other.example.com" },
        { bucketName: "another-bucket" },
        { region: "other-region" },
        { usePathStyle: false },
    ])("rejects editing destination addressing %j", async (change) => {
        await expect(
            objectStorageConnectionService.save("organization-1", { ...connection, ...change }),
        ).rejects.toThrow(
            "Storage Connection destination cannot change. Create a new Storage Connection for the new destination.",
        );
        expect(mocks.update).not.toHaveBeenCalled();
    });
    it("allows credential rotation and display or storage-class edits without moving existing artifacts", async () => {
        const result = await objectStorageConnectionService.save("organization-1", {
            ...connection,
            name: "Renamed",
            accessKeyId: "new-access",
            secretKey: "new-secret",
            storageClass: "STANDARD_IA",
        });
        expect(result).toMatchObject({
            name: "Renamed",
            endpoint: connection.endpoint,
            bucketName: connection.bucketName,
            encryptedAccessKeyId: "encrypted:new-access",
            encryptedSecretKey: "encrypted:new-secret",
            storageClass: "STANDARD_IA",
        });
    });
    it("rejects a new Storage Connection without both keys as a user-facing error", async () => {
        await expect(
            objectStorageConnectionService.save("organization-1", {
                ...connection,
                id: undefined,
                secretKey: "",
            } as never),
        ).rejects.toThrow(new ServiceException("Access key and secret key are required."));
        expect(mocks.create).not.toHaveBeenCalled();
    });
    it("names a Storage Connection name the Organization already uses", async () => {
        mocks.create.mockRejectedValueOnce(
            new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "test" }),
        );
        await expect(
            objectStorageConnectionService.save("organization-1", {
                ...connection,
                id: undefined,
                name: "R2 backups",
                accessKeyId: "access",
                secretKey: "secret",
            } as never),
        ).rejects.toThrow(
            new ServiceException("A Storage Connection named R2 backups already exists. Choose another name."),
        );
    });
});

describe("Fastploy Backups", () => {
    const managed = { id: "fastploy", organizationId: "organization-1", name: "Fastploy Backups", managed: true };
    beforeEach(() => vi.clearAllMocks());

    it("signs a credential for the job's policy and use instead of reading a stored key", async () => {
        mocks.find.mockResolvedValue(managed);
        mocks.credentials.mockReturnValue({ accessKeyId: "parent", secretAccessKey: "derived", sessionToken: "token" });
        const access = { policyId: "policy-1", use: "write" as const, ttlSeconds: 90 };
        await expect(
            objectStorageConnectionService.getCredentials("organization-1", "fastploy", access),
        ).resolves.toMatchObject({ accessKeyId: "parent", secretKey: "derived", sessionToken: "token" });
        expect(mocks.credentials).toHaveBeenCalledWith({ organizationId: "organization-1", ...access });
        await expect(objectStorageConnectionService.getCredentials("organization-1", "fastploy")).rejects.toThrow(
            "Fastploy Backups only holds database backups.",
        );
    });

    it("cannot be edited, renamed into, deleted, or used for the registry", async () => {
        mocks.find.mockResolvedValue(managed);
        const edit = {
            id: "fastploy",
            name: "Mine",
            endpoint: "e",
            bucketName: "b",
            region: "r",
            usePathStyle: true,
            accessKeyId: "",
            secretKey: "",
        };
        await expect(objectStorageConnectionService.save("organization-1", edit)).rejects.toThrow(
            "Fastploy Backups is Fastploy's own storage and cannot be edited.",
        );
        await expect(
            objectStorageConnectionService.save("organization-1", { ...edit, id: undefined, name: "Fastploy Backups" }),
        ).rejects.toThrow("cannot be edited");
        mocks.findFirst.mockResolvedValue({ managed: true, _count: { backupPolicies: 0 } });
        await expect(objectStorageConnectionService.deleteById("organization-1", "fastploy", vi.fn())).rejects.toThrow(
            "Fastploy Backups cannot be deleted.",
        );
        mocks.findUnique.mockResolvedValue(managed);
        await expect(objectStorageConnectionService.getCredentialsByIdSystem("fastploy")).rejects.toThrow(
            "Fastploy Backups only holds database backups.",
        );
    });
});

describe("Storage Connections offered", () => {
    it("offers Fastploy Backups only while it is switched on, and never returns keys", async () => {
        mocks.findMany.mockResolvedValue([
            {
                id: "fastploy",
                name: "Fastploy Backups",
                managed: true,
                encryptedAccessKeyId: "",
                encryptedSecretKey: "",
            },
            { id: "own", name: "r2", managed: false, encryptedAccessKeyId: "enc-id", encryptedSecretKey: "enc-secret" },
        ]);
        mocks.available.mockReturnValue(true);
        expect((await objectStorageConnectionService.getAll("organization-1")).map(({ id }) => id)).toEqual([
            "fastploy",
            "own",
        ]);
        mocks.available.mockReturnValue(false);
        const offered = await objectStorageConnectionService.getAll("organization-1");
        expect(offered).toEqual([
            expect.objectContaining({ id: "own", encryptedAccessKeyId: "", encryptedSecretKey: "" }),
        ]);
    });
});
