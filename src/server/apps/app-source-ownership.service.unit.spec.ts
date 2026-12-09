import type { Prisma } from "@prisma/client";
import appSourceOwnershipService, { fileKeysOf } from "./app-source-ownership.service";

const db = vi.hoisted(() => ({ findFirst: vi.fn(), update: vi.fn() }));
vi.mock("../adapters/db.client", () => ({ default: { client: { stackMember: db } } }));
const publish = vi.hoisted(() => vi.fn());
vi.mock("../utils/live-changes.utils", () => ({ liveChanges: { publish } }));

const findMember = vi.fn();
const countDeleting = vi.fn(async () => 0);
const client = {
    stackMember: { findFirst: findMember },
    app: { count: countDeleting },
} as unknown as Prisma.TransactionClient;
const member = (managedFields: string[]) => ({
    managedFields: JSON.stringify(managedFields),
    overriddenFields: "[]",
    stack: { name: "shop" },
});

describe("assertBackupsEditable", () => {
    beforeEach(() => findMember.mockReset());

    it("refuses changing a database schedule that fastploy.yaml's backup manages", async () => {
        findMember.mockResolvedValue(member(["backupPolicy"]));
        await expect(
            appSourceOwnershipService.assertBackupsEditable(client, "app-db", "DATABASE_LOGICAL"),
        ).rejects.toThrow(
            "This database's backups are managed by fastploy.yaml in Stack shop. Change backup in the file instead.",
        );
        expect(findMember).toHaveBeenCalledWith(
            expect.objectContaining({ where: { appId: "app-db", stack: { configurationMode: "FILE" } } }),
        );
    });

    it("allows it once overridden, or while the App or its Project is being deleted", async () => {
        findMember.mockResolvedValue({ ...member(["backupPolicy"]), overriddenFields: '["backupPolicy"]' });
        await expect(
            appSourceOwnershipService.assertBackupsEditable(client, "app-db", "DATABASE_LOGICAL"),
        ).resolves.toBeUndefined();

        findMember.mockResolvedValue(member(["backupPolicy"]));
        countDeleting.mockResolvedValueOnce(1);
        await expect(
            appSourceOwnershipService.assertBackupsEditable(client, "app-db", "DATABASE_LOGICAL"),
        ).resolves.toBeUndefined();
        expect(countDeleting).toHaveBeenLastCalledWith({
            where: {
                id: "app-db",
                OR: [{ deletionStatus: { not: null } }, { project: { deletionRequestedAt: { not: null } } }],
            },
        });
    });

    it("allows Volume schedules, databases the file leaves to the dashboard, and Apps outside a file", async () => {
        findMember.mockResolvedValue(member(["backupPolicy"]));
        await expect(appSourceOwnershipService.assertBackupsEditable(client, "app", "VOLUME")).resolves.toBeUndefined();
        findMember.mockResolvedValue(member(["replicas"]));
        await expect(
            appSourceOwnershipService.assertBackupsEditable(client, "app-db", "POSTGRES_PHYSICAL"),
        ).resolves.toBeUndefined();
        findMember.mockResolvedValue(null);
        await expect(
            appSourceOwnershipService.assertBackupsEditable(client, "app-db", "DATABASE_LOGICAL"),
        ).resolves.toBeUndefined();
    });
});

describe("assertProtectionEditable", () => {
    beforeEach(() => findMember.mockReset());

    it("refuses credential changes while fastploy.yaml's protection manages them, and allows them otherwise", async () => {
        findMember.mockResolvedValue(member(["protection"]));
        await expect(appSourceOwnershipService.assertProtectionEditable(client, "app-web")).rejects.toThrow(
            "This App's protection is managed by fastploy.yaml in Stack shop. Change protection in the file instead.",
        );
        findMember.mockResolvedValue(member(["replicas"]));
        await expect(appSourceOwnershipService.assertProtectionEditable(client, "app-web")).resolves.toBeUndefined();
        findMember.mockResolvedValue(null);
        await expect(appSourceOwnershipService.assertProtectionEditable(client, "app-web")).resolves.toBeUndefined();
    });
});

describe("assertEditable", () => {
    beforeEach(() => findMember.mockReset());
    const managedImage = (fileImage: string | null) => ({
        ...member(["containerImageSource", "replicas", "dockerBuildArgs"]),
        fileImage,
        app: { containerImageSource: "ghcr.io/acme/web:abc", replicas: 2, dockerBuildArgs: "encrypted" },
    });
    const edit = (changes: Prisma.AppUncheckedUpdateInput) =>
        appSourceOwnershipService.assertEditable(client, "app-web", changes);

    it("lets CI change the tag or digest of the file's image, and nothing else the file manages", async () => {
        findMember.mockResolvedValue(managedImage("ghcr.io/acme/web"));
        await expect(edit({ containerImageSource: "ghcr.io/acme/web:def" })).resolves.toBeUndefined();
        await expect(
            edit({ containerImageSource: `ghcr.io/acme/web@sha256:${"a".repeat(64)}` }),
        ).resolves.toBeUndefined();
        await expect(edit({ dockerBuildArgs: null, replicas: 2, cpuLimit: 500 })).resolves.toBeUndefined();
        await expect(edit({ containerImageSource: "ghcr.io/evil/web:1" })).rejects.toThrow(
            "The image is managed by fastploy.yaml in Stack shop. Change image in the file instead.",
        );
        await expect(edit({ replicas: 3 })).rejects.toThrow(
            "Replicas are managed by fastploy.yaml in Stack shop. Change replicas in the file instead.",
        );
    });

    it("takes the App's repository before the file's image was recorded, and leaves Apps outside a file alone", async () => {
        findMember.mockResolvedValue(managedImage(null));
        await expect(edit({ containerImageSource: "ghcr.io/acme/web:def" })).resolves.toBeUndefined();
        findMember.mockResolvedValue(null);
        await expect(edit({ containerImageSource: "ghcr.io/evil/web:1" })).resolves.toBeUndefined();
    });
});

describe("assertUnmanaged", () => {
    beforeEach(() => findMember.mockReset());

    it("sends a change to public ports the file sets to expose", async () => {
        findMember.mockResolvedValue(member(["publicPorts"]));
        await expect(appSourceOwnershipService.assertUnmanaged(client, "app-web", ["publicPorts"])).rejects.toThrow(
            "TCP/UDP ports are managed by fastploy.yaml in Stack shop. Change expose in the file instead.",
        );
        await expect(
            appSourceOwnershipService.assertUnmanaged(client, "app-web", ["publicPorts"], { source: "stack" }),
        ).resolves.toBeUndefined();
    });

    it("refuses the first field the file manages, and leaves the others, other Apps and the file's apply alone", async () => {
        findMember.mockResolvedValue(member(["appPorts", "env.API_URL"]));
        await expect(
            appSourceOwnershipService.assertUnmanaged(client, "app-web", ["env.LOG_LEVEL", "env.API_URL"]),
        ).rejects.toThrow("API_URL is managed by fastploy.yaml in Stack shop. Change env in the file instead.");
        await expect(
            appSourceOwnershipService.assertUnmanaged(client, "app-web", ["routes", "env.LOG_LEVEL"]),
        ).resolves.toBeUndefined();
        await expect(
            appSourceOwnershipService.assertUnmanaged(client, "app-web", ["appPorts"], { source: "stack" }),
        ).resolves.toBeUndefined();
        findMember.mockResolvedValue(null);
        await expect(
            appSourceOwnershipService.assertUnmanaged(client, "app-web", ["appPorts"]),
        ).resolves.toBeUndefined();
    });

    it("lets fields someone overrode through, and still refuses the rest", async () => {
        findMember.mockResolvedValue({ ...member(["replicas", "env.API_URL"]), overriddenFields: '["env.API_URL"]' });
        await expect(
            appSourceOwnershipService.assertUnmanaged(client, "app-web", ["env.API_URL"]),
        ).resolves.toBeUndefined();
        await expect(appSourceOwnershipService.assertUnmanaged(client, "app-web", ["replicas"])).rejects.toThrow(
            "Replicas are managed by fastploy.yaml",
        );
        findMember.mockResolvedValue({
            ...member(["replicas", "cpuLimit"]),
            overriddenFields: '["replicas"]',
            fileImage: null,
            app: { replicas: 2, cpuLimit: 500, containerImageSource: null },
        });
        await expect(
            appSourceOwnershipService.assertEditable(client, "app-web", { replicas: 3 }),
        ).resolves.toBeUndefined();
        await expect(appSourceOwnershipService.assertEditable(client, "app-web", { cpuLimit: 1000 })).rejects.toThrow(
            "CPU and memory is managed by fastploy.yaml",
        );
    });

    it("asks nothing when no field changes", async () => {
        await appSourceOwnershipService.assertUnmanaged(client, "app-web", []);
        expect(findMember).not.toHaveBeenCalled();
    });
});

describe("refusal messages", () => {
    it.each([
        [
            "healthCheckTcpPort",
            "The health check is managed by fastploy.yaml in Stack shop. Change healthcheck in the file instead.",
        ],
        [
            "memoryLimit",
            "CPU and memory is managed by fastploy.yaml in Stack shop. Change resources in the file instead.",
        ],
        [
            "dockerBuildArgs",
            "The build settings are managed by fastploy.yaml in Stack shop. Change build in the file instead.",
        ],
        [
            "buildVariableNames",
            "The variables used at build are managed by fastploy.yaml in Stack shop. Change build.env in the file instead.",
        ],
        [
            "extensions.vector",
            "The vector extension is managed by fastploy.yaml in Stack shop. Change extensions in the file instead.",
        ],
        ["publicAccess", "Public access is managed by fastploy.yaml in Stack shop. Change public in the file instead."],
        [
            "somethingNew",
            "This setting is managed by fastploy.yaml in Stack shop. Change somethingNew in the file instead.",
        ],
    ])("name %s in the file's words", async (field, message) => {
        findMember.mockResolvedValue(member([field]));
        await expect(appSourceOwnershipService.assertUnmanaged(client, "app-web", [field])).rejects.toThrow(message);
    });
});

describe("override", () => {
    beforeEach(() => {
        db.findFirst.mockReset();
        db.update.mockReset();
        publish.mockReset();
    });

    it("adds fields the file sets to the App's overrides, once each", async () => {
        db.findFirst.mockResolvedValue({
            id: "member",
            stackId: "stack",
            managedFields: '["replicas","cpuLimit","env.MODE"]',
            overriddenFields: '["replicas"]',
        });
        await expect(appSourceOwnershipService.override("app-web", ["env.MODE", "replicas"])).resolves.toEqual([
            "env.MODE",
            "replicas",
        ]);
        expect(db.update).toHaveBeenCalledWith({
            where: { id: "member" },
            data: { overriddenFields: '["env.MODE","replicas"]' },
        });
        expect(publish).toHaveBeenCalledWith({ topic: "app", id: "app-web" });
        expect(publish).toHaveBeenCalledWith({ topic: "stack", id: "stack" });
    });

    it("refuses fields the file does not set, and Apps that follow no file", async () => {
        db.findFirst.mockResolvedValue({
            id: "member",
            stackId: "stack",
            managedFields: '["replicas"]',
            overriddenFields: "[]",
        });
        await expect(appSourceOwnershipService.override("app-web", ["routes"])).rejects.toThrow(
            "fastploy.yaml does not set routes for this App.",
        );
        db.findFirst.mockResolvedValue(null);
        await expect(appSourceOwnershipService.override("app-web", ["replicas"])).rejects.toThrow(
            "This App does not follow a fastploy.yaml.",
        );
        expect(db.update).not.toHaveBeenCalled();
    });
});

describe("fileKeysOf", () => {
    it("names the service keys that hold a managed field", () => {
        expect(fileKeysOf("cpuLimit")).toEqual(["resources"]);
        expect(fileKeysOf("replicas")).toEqual(["replicas", "autoscale"]);
        expect(fileKeysOf("githubRepositoryName")).toEqual(["image", "build"]);
        expect(fileKeysOf("appPorts")).toEqual(["port", "ports"]);
        expect(fileKeysOf("publicPorts")).toEqual(["expose"]);
        expect(fileKeysOf("buildVariableNames")).toEqual(["build.env"]);
        expect(fileKeysOf("env.API_URL")).toEqual(["env.API_URL"]);
        expect(fileKeysOf("extensions.vector")).toEqual(["extensions.vector"]);
        expect(fileKeysOf("somethingNew")).toEqual([]);
    });
});
