const mocks = vi.hoisted(() => {
    const content = {
        appModel: { name: "default", appType: "MYSQL", variables: {}, securityContextPrivileged: false },
        inputSettings: [
            { key: "name", label: "Name", value: "default", isEnvVar: false, randomGeneratedIfEmpty: false },
        ],
        appVolumes: [],
        appFileMounts: [],
        appPorts: [],
    };
    return {
        canonical: { name: "Trusted", iconName: "icon", templates: [content] },
        save: vi.fn(),
        extended: vi.fn(),
        saveVolume: vi.fn(),
        saveFileMount: vi.fn(),
        savePort: vi.fn(),
        postCreate: new Map<string, (apps: unknown[]) => Promise<unknown[]>>(),
        events: [] as string[],
    };
});
vi.mock("@/shared/templates/all.templates", () => ({
    allTemplates: [mocks.canonical],
    databaseTemplates: [mocks.canonical],
}));
vi.mock("../templates/template-builders", () => ({ postCreateTemplateFunctions: mocks.postCreate }));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            $transaction: async (fn: (tx: unknown) => unknown) => {
                mocks.events.push("transaction");
                try {
                    return await fn({});
                } finally {
                    mocks.events.push("commit");
                }
            },
        },
    },
}));
vi.mock("./app.service", () => ({
    default: {
        save: mocks.save,
        getExtendedForSnapshot: mocks.extended,
        saveVolume: mocks.saveVolume,
        saveFileMount: mocks.saveFileMount,
        savePort: mocks.savePort,
        saveAppChildren: <T>(items: T[], appId: string, save: (item: T & { appId: string }) => Promise<unknown>) =>
            Promise.all(items.map((item) => save({ ...item, appId }))),
    },
}));

import { createTestApp } from "@/__tests__/app-test.utils";
import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import type { AppTemplateModel } from "@/shared/model/app-template.model";
import { referenceVariable, SELF_SERVICE } from "@/shared/utils/reference-variable.utils";
import service from "./app-template.service";

beforeEach(() => {
    vi.clearAllMocks();
    mocks.events.length = 0;
    mocks.save.mockResolvedValue({ id: "new-app" });
    mocks.extended.mockResolvedValue({ id: "new-app", name: "Trusted", appType: "APP", variables: {} });
});
it("creates from canonical configuration while preserving declared user input", async () => {
    const input = structuredClone(mocks.canonical);
    Object.assign(input.templates[0].appModel, {
        id: "victim",
        securityContextPrivileged: true,
        variables: { HOST_SECRET: "attack" },
    });
    input.templates[0].inputSettings[0].value = "chosen-name";
    expect(await service.createAppFromTemplate("project", "env", input as unknown as AppTemplateModel)).toEqual([
        "new-app",
    ]);
    expect(mocks.save).toHaveBeenCalledWith(
        expect.objectContaining({
            name: "chosen-name",
            securityContextPrivileged: false,
            variables: {},
            projectId: "project",
            environmentId: "env",
            iconSource: "icon",
            templateName: "Trusted",
        }),
        false,
        {},
    );
    expect(mocks.save.mock.calls[0][0]).not.toHaveProperty("id");
    expect(mocks.canonical.templates[0].inputSettings[0].value).toBe("default");
});
it.each(["id", "__proto__", "securityContextPrivileged", "environmentId"])(
    "rejects undeclared input %s before writes",
    async (key) => {
        const input = structuredClone(mocks.canonical);
        input.templates[0].inputSettings[0].key = key;
        await expect(
            service.createAppFromTemplate("project", "env", input as unknown as AppTemplateModel),
        ).rejects.toThrow("Invalid template input");
        expect(mocks.save).not.toHaveBeenCalled();
    },
);
it("rejects object-valued prototype payloads and duplicate inputs", async () => {
    const input = structuredClone(mocks.canonical);
    Object.assign(input.templates[0].inputSettings[0], { value: { id: "victim" } });
    await expect(
        service.createAppFromTemplate("project", "env", input as unknown as AppTemplateModel),
    ).rejects.toThrow();
    input.templates[0].inputSettings[0].value = "default";
    input.templates[0].inputSettings.push(input.templates[0].inputSettings[0]);
    await expect(
        service.createAppFromTemplate("project", "env", input as unknown as AppTemplateModel),
    ).rejects.toThrow();
});

it("preserves the setup form's App name field without trusting other App fields", async () => {
    const input = structuredClone(mocks.canonical);
    const declared = mocks.canonical.templates[0].inputSettings;
    mocks.canonical.templates[0].inputSettings = [];
    input.templates[0].inputSettings = [];
    input.templates[0].appModel.name = "my-nginx";
    try {
        await service.createAppFromTemplate("project", "env", input as unknown as AppTemplateModel);
        expect(mocks.save.mock.calls[0][0].name).toBe("my-nginx");
    } finally {
        mocks.canonical.templates[0].inputSettings = declared;
    }
});

it("sizes a database only for server-side callers, never from the submitted template", async () => {
    const volume = { containerMountPath: "/data", size: 10_240, shareWithOtherApps: false };
    mocks.canonical.templates[0].appVolumes = [volume] as never;
    try {
        const input = structuredClone(mocks.canonical);
        input.templates[0].appVolumes = [{ ...volume, size: 1 }] as never;
        await service.createAppFromTemplate("project", "env", input as unknown as AppTemplateModel);
        expect(mocks.saveVolume.mock.calls[0][0]).toMatchObject({ size: 10_240, appId: "new-app" });

        expect(mocks.save.mock.calls[0][0]).not.toHaveProperty("cpuReservation");

        await service.createAppFromTemplate("project", "env", input as unknown as AppTemplateModel, {
            size: { volumeSize: 4_096, cpuReservation: 500, memoryReservation: null },
        });
        expect(mocks.saveVolume.mock.calls[1][0]).toMatchObject({ size: 4_096, appId: "new-app" });
        expect(mocks.save.mock.calls[1][0]).toMatchObject({ cpuReservation: 500, memoryReservation: null });
        expect(mocks.canonical.templates[0].appVolumes[0]).toMatchObject({ size: 10_240 });
        expect(mocks.canonical.templates[0].appModel).not.toHaveProperty("cpuReservation");
    } finally {
        mocks.canonical.templates[0].appVolumes = [];
    }
});

it("creates a database from its engine's template under the name given, on the Volume size given", async () => {
    const volume = { containerMountPath: "/data", size: 10_240, shareWithOtherApps: false };
    const declared = mocks.canonical.templates[0].inputSettings;
    mocks.canonical.templates[0].inputSettings = [];
    mocks.canonical.templates[0].appVolumes = [volume] as never;
    try {
        expect(
            await service.createDatabase("project", "env", {
                appType: "MYSQL",
                name: "shop-restored",
                size: { volumeSize: 20_480 },
            }),
        ).toBe("new-app");
        expect(mocks.save.mock.calls[0][0]).toMatchObject({ name: "shop-restored", projectId: "project" });
        expect(mocks.saveVolume.mock.calls[0][0]).toMatchObject({ size: 20_480 });
    } finally {
        mocks.canonical.templates[0].inputSettings = declared;
        mocks.canonical.templates[0].appVolumes = [];
    }
});

it("refuses a database of an engine no template has", async () => {
    await expect(service.createDatabase("project", "env", { appType: "ORACLE" })).rejects.toThrow(
        "Fastploy has no template for ORACLE.",
    );
    expect(mocks.save).not.toHaveBeenCalled();
});

it("turns a template's reference to itself into one by the name its App got", async () => {
    mocks.extended.mockResolvedValueOnce({
        id: "new-app",
        name: "Docmost 2",
        appType: "APP",
        variables: { APP_URL: referenceVariable(SELF_SERVICE, "URL"), OTHER: "plain" },
    });
    await service.createAppFromTemplate(
        "project",
        "env",
        structuredClone(mocks.canonical) as unknown as AppTemplateModel,
    );
    expect(mocks.save).toHaveBeenLastCalledWith(
        { id: "new-app", variables: { APP_URL: referenceVariable("docmost-2", "URL"), OTHER: "plain" } },
        false,
        {},
    );
    expect(mocks.extended).toHaveBeenCalledTimes(2);
});

it("saves nothing more when a template names no placeholder", async () => {
    await service.createAppFromTemplate(
        "project",
        "env",
        structuredClone(mocks.canonical) as unknown as AppTemplateModel,
    );
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.extended).toHaveBeenCalledTimes(1);
});

it("saves only what a post-create function changed of the Apps it created", async () => {
    const at = new Date(0);
    const created = createTestApp({
        id: "new-app",
        name: "Trusted",
        variables: { MODE: "default" },
        appPorts: [{ id: "port-1", appId: "new-app", port: 80, protocol: "TCP", createdAt: at, updatedAt: at }],
    });
    mocks.extended.mockResolvedValue(created);
    const mount = { appId: "new-app", containerMountPath: "/config.toml", content: "key = 1" };
    mocks.postCreate.set("Trusted", async ([app]) => [
        { ...(app as typeof created), variables: { MODE: "set" }, appFileMounts: [mount] },
    ]);
    try {
        await service.createAppFromTemplate(
            "project",
            "env",
            structuredClone(mocks.canonical) as unknown as AppTemplateModel,
        );
    } finally {
        mocks.postCreate.clear();
    }
    expect(mocks.save).toHaveBeenLastCalledWith({ variables: { MODE: "set" }, id: "new-app" }, false, {});
    expect(mocks.saveFileMount).toHaveBeenCalledWith(mount, {});
    expect(mocks.savePort).not.toHaveBeenCalled();
});

it.each([
    ["adds a Volume", (app: AppExecutionModel) => [{ ...app, appVolumes: [volume(undefined, 1_024)] }]],
    ["grows a Volume", (app: AppExecutionModel) => [{ ...app, appVolumes: [volume("volume-1", 2_048)] }]],
    ["returns an App it did not create", (app: AppExecutionModel) => [{ ...app, id: "other-app" }]],
])("refuses a post-create function that %s, before anything is saved for it", async (_case, change) => {
    mocks.extended.mockResolvedValue(createTestApp({ id: "new-app", appVolumes: [volume("volume-1", 1_024)] }));
    mocks.postCreate.set("Trusted", async ([app]) => change(app as AppExecutionModel));
    try {
        await expect(
            service.createAppFromTemplate(
                "project",
                "env",
                structuredClone(mocks.canonical) as unknown as AppTemplateModel,
            ),
        ).rejects.toThrow("post-create step");
    } finally {
        mocks.postCreate.clear();
    }
    expect(mocks.saveVolume).not.toHaveBeenCalled();
});

it("saves a Volume a post-create function changes without growing it", async () => {
    mocks.extended.mockResolvedValue(createTestApp({ id: "new-app", appVolumes: [volume("volume-1", 1_024)] }));
    const readOnly = { ...(volume("volume-1", 1_024) as object), readOnly: true };
    mocks.postCreate.set("Trusted", async ([app]) => [{ ...(app as AppExecutionModel), appVolumes: [readOnly] }]);
    try {
        await service.createAppFromTemplate(
            "project",
            "env",
            structuredClone(mocks.canonical) as unknown as AppTemplateModel,
        );
    } finally {
        mocks.postCreate.clear();
    }
    expect(mocks.saveVolume).toHaveBeenCalledWith(expect.objectContaining({ id: "volume-1", readOnly: true }), {});
});

function volume(id: string | undefined, size: number) {
    const at = new Date(0);
    return {
        ...(id ? { id } : {}),
        appId: "new-app",
        containerMountPath: "/data",
        size,
        shareWithOtherApps: false,
        sharedAccess: false,
        sharedVolumeId: null,
        stackVolumeName: null,
        readOnly: false,
        createdAt: at,
        updatedAt: at,
    } as never;
}
