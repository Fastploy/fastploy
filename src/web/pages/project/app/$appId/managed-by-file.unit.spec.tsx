import { cleanup, fireEvent, type RenderOptions, render, screen, waitFor, within } from "@testing-library/react";
import { type ReactElement, type ReactNode, useEffect } from "react";
import { toast } from "sonner";
import { createTestApi } from "@/__tests__/api-test-client";
import { answerFileRoutes } from "@/__tests__/app-settings-test.utils";
import { createTestApp } from "@/__tests__/app-test.utils";
import { renderManaged as renderManagedUi } from "@/__tests__/managed-file-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";

const now = new Date(0);
/** What the App's runtime routes answer for the cards these specs render. */
const appJobs = {
    cronJobs: [
        {
            id: "job-1",
            appId: "demo-app",
            name: "cleanup",
            schedule: "0 3 * * *",
            command: "yarn cleanup",
            enabled: true,
            timeoutMinutes: 60,
            createdAt: now,
            updatedAt: now,
        },
    ],
    runs: [],
    runsUnavailable: false,
};
const extensions = [
    { name: "vector", defaultVersion: "0.8.1", installedVersion: "0.8.1", schema: "public", comment: "vector type" },
];
const databaseCredentials = {
    databaseName: "shop",
    username: "app",
    password: "pw",
    hostname: "svc-db",
    port: 5432,
    internalConnectionUrl: "x",
};
vi.mock("./general/use-resource-suggestions", () => ({ useResourceSuggestions: () => ({}) }));
vi.mock("./general/app-source-wizard/app-source-wizard-dialog", () => ({ AppSourceWizardDialog: () => null }));
vi.mock("./networking/domain-edit-dialog", () => ({ default: ({ children }: { children: unknown }) => children }));
vi.mock("./volumes/storage-edit-overlay", () => ({ default: ({ children }: { children: unknown }) => children }));
vi.mock("./volumes/shared-storage-edit-overlay", () => ({
    default: ({ children }: { children: unknown }) => children,
}));
vi.mock("./jobs/cron-job-edit-dialog", () => ({ default: ({ children }: { children: unknown }) => children }));
vi.mock("./jobs/run-command-dialog", () => ({ default: () => null }));
vi.mock("./jobs/job-run-dialog", () => ({ default: () => null }));
/** fastploy.yaml's save choice: the fake routes answer `{ status, data }`. */
const overrideFileFields = vi.fn(
    async (_appId: string, _fields: string[]): Promise<{ status: string; message?: string }> => ({ status: "success" }),
);
const proposeFileChanges = vi.fn(async () => ({
    status: "success",
    data: { kind: "pull-request", url: "https://github.com/acme/shop/pull/7", number: 7 },
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn() }) }));

import HealthCheckSettings from "./advanced/health-check-settings";
import ConnectionPooling from "./database/connection-pooling";
import PostgresExtensions from "./database/postgres-extensions";
import GeneralAppBuildConfig from "./general/app-build-config";
import GeneralAppContainerConfig from "./general/app-container-config";
import GeneralAppResourceLimits from "./general/app-resource-limits";
import GeneralAppSource from "./general/app-source";
import PreDeployStep from "./general/pre-deploy-step";
import JobsTab from "./jobs/jobs-tab";
import { FileChip, useFileGuardedSave } from "./managed-by-file";
import AppDomainsList from "./networking/domains";
import PrivateNetworking from "./networking/private-networking";
import PublicAccess from "./networking/public-access";
import EnvEdit from "./variables/env-edit";
import ZeeliVaultSelection from "./variables/zeeli-vault-selection";
import StorageList from "./volumes/storages";

let api = createTestApi();

/** Renders a card of an App whose fastploy.yaml sets `managedFields`, with the dashboard's API answering. */
function renderManaged(
    ui: ReactElement,
    managedFields: string[],
    options?: RenderOptions & { overriddenFields?: string[] },
) {
    const Inner = options?.wrapper;
    const routing = createTestRouter();
    const wrapper = ({ children }: { children: ReactNode }) => (
        <routing.wrapper>
            <api.wrapper>{Inner ? <Inner>{children}</Inner> : children}</api.wrapper>
        </routing.wrapper>
    );
    return renderManagedUi(ui, managedFields, { ...options, wrapper });
}

/** The bodies the pre-deploy step was saved with. */
const preDeploySaves = () =>
    api.calls.filter(({ contract }) => contract === appContracts.saveAppPreDeployStep).map(({ body }) => body);

/** Every field a fastploy.yaml service can set, as its Stack member records them. */
const EVERYTHING = [
    "sourceType",
    "buildMethod",
    "containerImageSource",
    "gitUrl",
    "gitBranch",
    "githubAppInstallationId",
    "githubRepositoryId",
    "githubRepositoryOwner",
    "githubRepositoryName",
    "rootDirectory",
    "dockerfilePath",
    "dockerBuildContext",
    "dockerBuildTarget",
    "dockerBuildArgs",
    "startCommand",
    "replicas",
    "autoscalingEnabled",
    "autoscalingMinReplicas",
    "autoscalingMaxReplicas",
    "autoscalingCpuUtilization",
    "cpuReservation",
    "memoryReservation",
    "cpuLimit",
    "memoryLimit",
    "healthChechHttpGetPath",
    "healthCheckHttpPort",
    "healthCheckTcpPort",
    "healthCheckCommand",
    "healthCheckPeriodSeconds",
    "healthCheckTimeoutSeconds",
    "healthCheckFailureThreshold",
    "healthCheckStartPeriodSeconds",
    "preDeployCommand",
    "vaultSelection",
    "vaultKeys",
    "connectionPooling",
    "connectionPoolSize",
    "env.MODE",
    "appPorts",
    "domains",
    "appVolumes",
    "cronJobs",
    "backupPolicy",
    "extensions.vector",
    "publicAccess",
];

const FORMS = new Set([
    "the source",
    "the build",
    "the pre-deploy step",
    "the container command",
    "replicas and resources",
    "the health check",
    "the Zeeli Vault keys",
]);

/** Controls that stay disabled for reasons other than fastploy.yaml. */
const DISABLED_ANYWAY = new Set([
    // An attached Volume is edited on the App that owns it.
    "Edit /data",
]);

function controlName(element: HTMLElement) {
    const labelled = element.getAttribute("aria-label");
    if (labelled) return labelled;
    const id = element.getAttribute("id");
    const label = id ? document.querySelector(`label[for="${id}"]`)?.textContent : undefined;
    return (label ?? element.textContent ?? "").trim();
}

/** Every control a person cannot use, apart from those disabled for other reasons. */
function disabledControls(container: HTMLElement) {
    const roles = ["textbox", "spinbutton", "switch", "checkbox", "combobox", "tab", "button"] as const;
    return roles
        .flatMap((role) => within(container).queryAllByRole(role))
        .filter((control) => control.hasAttribute("disabled") || control.getAttribute("aria-readonly") === "true")
        .map(controlName)
        .filter((name) => !DISABLED_ANYWAY.has(name));
}

const now0 = new Date(0);
const webApp = createTestApp({
    sourceType: "GITHUB",
    buildMethod: "DOCKERFILE",
    gitUrl: "https://github.com/acme/shop.git",
    gitBranch: "main",
    githubRepositoryOwner: "acme",
    githubRepositoryName: "shop",
    startCommand: "yarn start --port 3000",
    preDeployCommand: "yarn migrate",
    replicas: 2,
    healthChechHttpGetPath: "/health",
    healthCheckHttpPort: 3000,
    vaultSelection: "SELECTED",
    vaultKeys: ["STRIPE_SECRET_KEY"],
    appPorts: [{ id: "port-1", appId: "demo-app", port: 3000, protocol: "TCP", createdAt: now0, updatedAt: now0 }],
    domains: [
        {
            id: "app-domain-1",
            appId: "demo-app",
            hostname: "web.example.com",
            pathPrefix: "/",
            port: 3000,
            domainId: "domain-1",
            domain: { name: "example.com", cloudflareZoneId: null },
            cloudflareProxied: false,
            status: "ACTIVE",
            statusMessage: null,
            lastCheckedAt: null,
            createdAt: now0,
            updatedAt: now0,
        },
    ],
    appVolumes: [
        {
            id: "volume-1",
            appId: "demo-app",
            containerMountPath: "/data",
            size: 1024,
            maxSize: 102_400,
            sharedAccess: false,
            shareWithOtherApps: false,
            sharedVolumeId: null,
            stackVolumeName: null,
            readOnly: false,
            handle: "volume-1",
            serverId: null,
            state: "PENDING",
            stateError: null,
            imageSize: null,
            createdAt: now0,
            updatedAt: now0,
        },
    ],
}) as AppExtendedModel;

const vaultLink = {
    vaultOrganizationName: "Acme",
    vaultProjectName: "shop",
    vaultEnvironmentName: "production",
    autoDeploy: false,
    latestVersion: 1,
    lastCheckedAt: null,
    lastError: null,
    disconnectedAt: null,
};

beforeEach(() => {
    api = createTestApi();
    answerFileRoutes(api, { overrideFileFields, proposeFileChanges });
    for (const contract of [
        appContracts.saveAppSource,
        appContracts.saveAppBuildConfig,
        appContracts.saveAppPreDeployStep,
        appContracts.saveAppContainerConfig,
        appContracts.saveAppResourceLimits,
        appContracts.saveAppHealthCheck,
        appContracts.saveAppPort,
        appContracts.deleteAppPort,
    ])
        api.answer(contract, undefined);
    for (const contract of [
        appContracts.saveConnectionPooling,
        appContracts.setPublicAccess,
        appContracts.installPostgresExtension,
        appContracts.removePostgresExtension,
        appContracts.deleteCronJob,
    ])
        api.answer(contract, undefined);
    api.answer(appContracts.getAppCronJobs, appJobs);
    api.answer(appContracts.listPostgresExtensions, extensions);
    api.answer(appContracts.getDatabaseCredentials, databaseCredentials);
    api.answer(appContracts.getAppVolumeUsage, []);
    api.answer(appContracts.listAppZeeliVaultKeys, ["STRIPE_SECRET_KEY"]);
    api.answer(appContracts.saveAppVariables, ({ body }) => body);
    api.answer(appContracts.saveAppZeeliVaultSelection, ({ body }) => body);
    vi.stubGlobal(
        "ResizeObserver",
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        },
    );
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

it.each([
    [
        "the source",
        <GeneralAppSource
            key="source"
            app={webApp}
            readonly={false}
            registryConnections={[]}
            gitConnections={[]}
            githubInstallations={[]}
        />,
    ],
    ["the build", <GeneralAppBuildConfig key="build" app={webApp} readonly={false} />],
    ["the pre-deploy step", <PreDeployStep key="predeploy" app={webApp} readonly={false} />],
    ["the container command", <GeneralAppContainerConfig key="container" app={webApp} readonly={false} />],
    ["the scale", <GeneralAppResourceLimits key="scale" app={webApp} readonly={false} serverCount={2} />],
    ["the health check", <HealthCheckSettings key="health" app={webApp} readonly={false} />],
    [
        "the Zeeli Vault keys",
        <ZeeliVaultSelection key="vault" app={webApp} link={vaultLink} variableNames={[]} readonly={false} />,
    ],
    ["the domains", <AppDomainsList key="domains" app={webApp} readonly={false} />],
    ["the private ports", <PrivateNetworking key="ports" app={webApp} readonly={false} />],
    ["the Volumes", <StorageList key="volumes" app={webApp} readonly={false} />],
    ["the cron jobs", <JobsTab key="jobs" app={webApp} readonly={false} everDeployed />],
])("keeps %s fastploy.yaml sets editable and marks it", async (what, card) => {
    const { container } = renderManaged(card, EVERYTHING, { wrapper: TooltipProvider });
    if (what === "the cron jobs") await screen.findByText(/yarn cleanup/);
    // Cards that read from the Compute settle first, so their rows are part of the check.
    await waitFor(() => expect(screen.queryByText(/Reading key names|Loading/)).toBeNull());
    expect(disabledControls(container)).toEqual([]);
    // A form marks each field the file sets; a collection's section title carries the mark (see app-tabs).
    if (FORMS.has(what)) expect(screen.getAllByLabelText("In fastploy.yaml").length).toBeGreaterThan(0);
    expect(screen.queryByText(/read-only|Set in fastploy.yaml/)).toBeNull();
});

it("keeps every variable editable, and marks the ones fastploy.yaml sets", async () => {
    const { container } = renderManaged(
        <EnvEdit
            app={webApp}
            variables={{ names: ["MODE"], form: { variables: "MODE=production", revision: "r" } }}
            readonly={false}
        />,
        EVERYTHING,
    );
    expect(disabledControls(container)).toEqual([]);
    expect(screen.getByText("In fastploy.yaml")).toBeTruthy();
    // The mark sits beside the line that sets MODE.
    expect((await screen.findAllByLabelText("In fastploy.yaml")).length).toBeGreaterThan(0);
});

it.each([
    ["pooling", <ConnectionPooling key="pooling" app={{ ...webApp, appType: "POSTGRES" }} readonly={false} />],
    ["public access", <PublicAccess key="public" app={{ ...webApp, appType: "POSTGRES" }} readonly={false} />],
    ["extensions", <PostgresExtensions key="extensions" app={{ ...webApp, appType: "POSTGRES" }} readonly={false} />],
])("keeps a database's %s fastploy.yaml sets editable and marks it", async (_what, card) => {
    const { container } = renderManaged(card, EVERYTHING);
    await waitFor(() => expect(screen.queryByText(/Loading/)).toBeNull());
    // A list read from the database keeps its refresh off until the read is done.
    await waitFor(() => expect(disabledControls(container)).toEqual([]));
    expect(screen.getAllByLabelText("In fastploy.yaml").length).toBeGreaterThan(0);
});

it("says nothing about fastploy.yaml when no file declares the App", () => {
    renderManaged(<PreDeployStep app={webApp} readonly={false} />, []);
    expect(screen.queryByLabelText("In fastploy.yaml")).toBeNull();
});

it("marks a field saved here since the file applied as differing from fastploy.yaml, naming the Stack", async () => {
    renderManaged(<PreDeployStep app={webApp} readonly={false} />, ["preDeployCommand", "preDeployBackup"], {
        overriddenFields: ["preDeployCommand"],
    });
    expect(screen.getAllByText("Differs from fastploy.yaml")).toHaveLength(1);
    fireEvent.focus(screen.getAllByLabelText("In fastploy.yaml")[0]);
    expect((await screen.findAllByText("In fastploy.yaml of Stack Shop")).length).toBeGreaterThan(0);
});

/** Hands the save guard of the demo App to the test. */
function GuardedSaveProbe({ onGuard }: { onGuard: (guarded: ReturnType<typeof useFileGuardedSave>) => void }) {
    const guarded = useFileGuardedSave("demo-app");
    useEffect(() => onGuard(guarded), [guarded, onGuard]);
    return null;
}

describe("saving a field fastploy.yaml sets", () => {
    /** Changes the pre-deploy command of an App whose file sets it, saves, and answers the dialog. */
    async function saveCommand(answer?: string) {
        renderManaged(<PreDeployStep app={webApp} readonly={false} />, ["preDeployCommand", "preDeployBackup"]);
        fireEvent.change(screen.getByLabelText("Pre-deploy command"), { target: { value: "yarn migrate:deploy" } });
        fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
        const dialog = await screen.findByRole("dialog", { name: "This setting is in fastploy.yaml" });
        if (answer) fireEvent.click(within(dialog).getByText(answer));
        fireEvent.click(within(dialog).getByRole("button", { name: answer === "Cancel" ? "Cancel" : "Save" }));
    }

    afterEach(() => vi.clearAllMocks());

    it("saves without asking when the change leaves the file's fields alone", async () => {
        renderManaged(<PreDeployStep app={webApp} readonly={false} />, ["preDeployCommand"]);
        fireEvent.click(screen.getByRole("switch", { name: "Back up databases first" }));
        fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
        await waitFor(() => expect(preDeploySaves()).toHaveLength(1));
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(overrideFileFields).not.toHaveBeenCalled();
    });

    it("saves, then opens a pull request that writes the change to the file by default", async () => {
        await saveCommand();
        await waitFor(() =>
            expect(proposeFileChanges).toHaveBeenCalledWith("demo-app", {
                fields: ["preDeployCommand"],
                mode: "write",
            }),
        );
        expect(overrideFileFields).toHaveBeenCalledWith("demo-app", ["preDeployCommand"]);
        expect(preDeploySaves()).toEqual([expect.objectContaining({ preDeployCommand: "yarn migrate:deploy" })]);
        expect(toast.success).toHaveBeenCalledWith(
            "Pull request #7 opened",
            expect.objectContaining({ action: expect.objectContaining({ label: "View pull request" }) }),
        );
    });

    it("keeps a temporary override without touching the file", async () => {
        await saveCommand("Save as a temporary override");
        await waitFor(() => expect(preDeploySaves()).toHaveLength(1));
        expect(overrideFileFields).toHaveBeenCalledWith("demo-app", ["preDeployCommand"]);
        expect(proposeFileChanges).not.toHaveBeenCalled();
    });

    it("opens a pull request that removes the setting from the file", async () => {
        await saveCommand("Stop managing it in the file");
        await waitFor(() =>
            expect(proposeFileChanges).toHaveBeenCalledWith("demo-app", {
                fields: ["preDeployCommand"],
                mode: "remove",
            }),
        );
    });

    it("saves nothing and shows no error on Cancel", async () => {
        await saveCommand("Cancel");
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expect(overrideFileFields).not.toHaveBeenCalled();
        expect(preDeploySaves()).toEqual([]);
        // The form's action settles after the dialog closes; until then Save shows a spinner without its name.
        expect(await screen.findByRole("button", { name: "Save changes" })).toBeTruthy();
    });

    it("stops before saving when the override is refused", async () => {
        vi.mocked(overrideFileFields).mockResolvedValueOnce({
            status: "error",
            message: "You can't change this Stack.",
        });
        await saveCommand();
        expect(await screen.findByText("You can't change this Stack.")).toBeTruthy();
        expect(preDeploySaves()).toEqual([]);
        expect(proposeFileChanges).not.toHaveBeenCalled();
    });

    it("asks once and opens one pull request when one Save bar saves several cards", async () => {
        let guarded!: ReturnType<typeof useFileGuardedSave>;
        renderManaged(
            <GuardedSaveProbe
                onGuard={(save) => {
                    guarded = save;
                }}
            />,
            ["replicas", "cpuLimit"],
        );
        const save = async () => ({ status: "success" }) as never;
        const saves = [guarded(["replicas"], save), guarded(["cpuLimit"], save)];
        const dialogs = await screen.findAllByRole("dialog", { name: "This setting is in fastploy.yaml" });
        expect(dialogs).toHaveLength(1);
        fireEvent.click(within(dialogs[0]).getByRole("button", { name: "Save" }));
        await Promise.all(saves);
        expect(overrideFileFields).toHaveBeenCalledTimes(1);
        expect(overrideFileFields).toHaveBeenCalledWith("demo-app", ["replicas", "cpuLimit"]);
        await waitFor(() =>
            expect(proposeFileChanges).toHaveBeenCalledWith("demo-app", {
                fields: ["replicas", "cpuLimit"],
                mode: "write",
            }),
        );
        expect(proposeFileChanges).toHaveBeenCalledTimes(1);
    });

    it("opens no pull request when the save fails", async () => {
        api.answer(appContracts.saveAppPreDeployStep, new ApiProblem(400, { detail: "Command too long." }));
        await saveCommand();
        expect(await screen.findByText("Command too long.")).toBeTruthy();
        expect(proposeFileChanges).not.toHaveBeenCalled();
    });
});

it("says in the header chip that fields the file sets stay editable here, how many differ, and opens the Stack", async () => {
    renderManaged(<FileChip />, ["replicas"], { overriddenFields: ["replicas", "domains"] });
    fireEvent.click(screen.getByRole("button", { name: /fastploy.yaml · Shop/ }));
    expect(await screen.findByText(/Change them here, then open a pull request/)).toBeTruthy();
    expect(screen.getByText(/2 settings differ from the file/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open fastploy.yaml" }).getAttribute("href")).toBe(
        "https://github.com/acme/shop/blob/main/fastploy.yaml",
    );
    expect(screen.getByRole("link", { name: "Open plan" }).getAttribute("href")).toBe(
        "/demo-project/demo-environment/stacks/stack-1/plan",
    );
    expect(screen.getByRole("link", { name: "Open Stack" }).getAttribute("href")).toBe(
        "/demo-project/demo-environment/stacks/stack-1",
    );
    expect(screen.queryByText(/read-only/)).toBeNull();
});

it("shows no header chip for an App no fastploy.yaml declares", () => {
    const { container } = render(<FileChip />);
    expect(container.textContent).toBe("");
});
