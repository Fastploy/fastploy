import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { AppVariablesViewModel } from "@/shared/model/env-edit.model";
import { RolePermissionEnum } from "@/shared/model/role-extended.model";
import type { StackAppMembershipModel } from "@/shared/model/stack.model";
import type { ZeeliVaultLinkViewModel } from "@/shared/model/zeeli-vault.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { useManagedFields } from "./managed-by-file";

const mocks = vi.hoisted(() => ({ tab: "overview", fallback: "", canDelete: true, openTab: vi.fn(), hash: "" }));
vi.mock("@tanstack/react-router", async (original) => ({
    ...(await original<typeof import("@tanstack/react-router")>()),
    useLocation: ({ select }: { select: (location: { hash: string }) => unknown }) => select({ hash: mocks.hash }),
}));
vi.mock("@/web/lib/permissions/use-permissions", () => ({
    usePermissions: () => ({ permissions: { canDeleteApp: () => mocks.canDelete } }),
}));
vi.mock("@/web/lib/hooks/use-tab-navigation", () => ({
    useTabNavigation: (fallback: string) => {
        mocks.fallback = fallback;
        return [mocks.tab, mocks.openTab];
    },
}));

/** Each child renders its name, its readonly prop and the fields fastploy.yaml sets that it can see, then its usage slot. */
function stub(name: string) {
    return {
        default: function Stub({ readonly, usage }: { readonly?: boolean; usage?: ReactNode }) {
            const managedFields = useManagedFields();
            return (
                <>
                    <p>
                        {name}
                        {readonly === undefined ? "" : readonly ? " (read-only)" : " (editable)"}
                        {managedFields.size ? ` managing ${[...managedFields].join(",")}` : ""}
                    </p>
                    {usage}
                </>
            );
        },
    };
}
vi.mock("./advanced/health-check-settings", () => stub("Health check"));
vi.mock("./networking/traffic-rules", () => stub("Traffic rules"));
vi.mock("./networking/protection-settings", () => stub("Protection"));
vi.mock("./networking/traffic-protection-settings", () => stub("Traffic protection"));
vi.mock("./overview/app-status", () => ({ ...stub("Status summary"), UsedBy: stub("Used by").default }));
vi.mock("./app-summary", () => stub("Summary"));
vi.mock("./app-action-buttons", () => ({ AppDangerZone: stub("Danger zone").default }));
vi.mock("./connect/db-credentials", () => stub("Credentials"));
vi.mock("./database/connection-pooling", () => stub("Connection pooling"));
vi.mock("./database/postgres-extensions", () => stub("Extensions list"));
vi.mock("./variables/env-edit", () => ({
    ...stub("Variables"),
}));
vi.mock("./variables/build-variables", () => stub("Build variables"));
// A real settings card, so the tab's one form sees its changes.
vi.mock("./variables/zeeli-vault-selection", async () => {
    const { useForm } = await import("react-hook-form");
    const { SettingsFormCard } = await import("@/web/components/custom/settings-form-card");
    return {
        default: function VaultKeys() {
            const form = useForm({ defaultValues: { key: "" } });
            return (
                <SettingsFormCard title="Zeeli Vault keys" form={form} save={vi.fn()} saved="Saved">
                    <input aria-label="Vault key" {...form.register("key")} />
                </SettingsFormCard>
            );
        },
    };
});
vi.mock("./general/app-build-config", () => stub("Build config"));
vi.mock("./general/app-container-config", () => stub("Container config"));
vi.mock("./general/app-resource-limits", () => stub("Scale card"));
vi.mock("./general/app-source", () => stub("Source"));
vi.mock("./general/git-automation", () => stub("Git automation"));
vi.mock("./general/previews", () => ({ ...stub("Previews"), PreviewVariables: stub("Preview variables").default }));
vi.mock("./jobs/jobs-tab", () => stub("Cron jobs list"));
vi.mock("./networking/public-ports", () => stub("TCP/UDP ports list"));
vi.mock("./networking/public-access", () => ({
    ...stub("Public access"),
    PublicAccessPointer: () => <p>Public access on Connect</p>,
}));
vi.mock("./networking/private-networking", () => ({
    ...stub("Private ports"),
    PrivateDomain: stub("Private domain").default,
}));
vi.mock("./networking/domains", () => stub("Domains list"));
vi.mock("./general/pre-deploy-step", () => stub("Pre-deploy step"));
vi.mock("./overview/deployments", () => stub("Deployments list"));
vi.mock("./overview/logs", () => stub("Logs"));
vi.mock("./overview/monitoring-app", () => stub("Monitoring"));
vi.mock("./overview/deploy-hook", () => stub("Deploy hook URL"));
vi.mock("./volumes/file-mount", () => stub("File mounts"));
vi.mock("./volumes/storages", () => stub("Volumes"));
vi.mock("./volumes/volume-backup", () => stub("Backups"));

import AppTabs from "./app-tabs";

/** The cards that are not stubbed, such as the pre-deploy step, save through the API. */
function Providers({ children }: { children: ReactNode }) {
    const [api] = useState(createTestApi);
    return (
        <api.wrapper>
            <TooltipProvider>{children}</TooltipProvider>
        </api.wrapper>
    );
}

const stack: StackAppMembershipModel = {
    stackId: "stack-1",
    stackName: "Shop",
    projectId: "demo-project",
    environmentId: "demo-environment",
    serviceName: "api",
    managedFields: ["replicas"],
    overriddenFields: [],
};

function renderTabs(
    tab: string,
    app: AppExtendedModel,
    {
        role = RolePermissionEnum.READWRITE,
        stackMembership,
        everDeployed = true,
        variables = { names: [] },
        zeeliVaultLink = null,
    }: {
        role?: RolePermissionEnum;
        stackMembership?: StackAppMembershipModel;
        everDeployed?: boolean;
        variables?: AppVariablesViewModel;
        zeeliVaultLink?: ZeeliVaultLinkViewModel | null;
    } = {},
) {
    mocks.tab = tab;
    render(
        <AppTabs
            app={app}
            role={role}
            storageConnections={[]}
            registryConnections={[]}
            gitConnections={[]}
            githubInstallations={[]}
            volumeBackups={[]}
            stackMembership={stackMembership ?? null}
            everDeployed={everDeployed}
            pushDeploySiblings={0}
            variables={variables}
            zeeliVaultLink={zeeliVaultLink}
            previews={{ environments: [], variables: { names: [] } }}
            privilegedAllowed={false}
            serverCount={2}
            environmentCount={1}
            previewSource={null}
            connectsTo={[]}
            usedBy={[]}
        />,
        { wrapper: Providers },
    );
}
const text = (value: string) => screen.queryByText(value);

// The pre-deploy step's switch measures itself.
beforeEach(() => {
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

it("shows the facts and usage on the overview, and the logs on their own tab", () => {
    renderTabs("overview", createTestApp({ containerImageSource: "nginx:1" }));
    expect(text("Status summary (editable)")).toBeTruthy();
    expect(text("Monitoring")).toBeTruthy();
    expect(text("Summary")).toBeTruthy();
    expect(screen.getAllByText("Logs")).toHaveLength(1);
    cleanup();
    renderTabs("logs", createTestApp());
    expect(screen.getByRole("tab", { name: "Logs" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getAllByText("Logs").length).toBeGreaterThan(1);
});

it("says when usage starts instead of drawing empty charts for an App that never deployed", () => {
    renderTabs("overview", createTestApp({ containerImageSource: "nginx:1" }), { everDeployed: false });
    expect(screen.getByRole("region", { name: "Usage" }).textContent).toBe("UsageAvailable after the first deploy.");
    expect(text("Monitoring")).toBeNull();
});

it("gives a database's overview its Backups, with what restores them, then the Apps that use it; an App's neither", () => {
    const volume = { id: "v", containerMountPath: "/data" } as AppExtendedModel["appVolumes"][number];
    renderTabs("overview", createTestApp({ appType: "POSTGRES", appVolumes: [volume] }));
    const backups = screen.getByRole("region", { name: "Backups" });
    expect(backups.textContent).toBe("Backups (editable)");
    expect(backups.nextElementSibling?.textContent).toBe("Used by");
    cleanup();
    renderTabs("overview", createTestApp({ appType: "APP", appVolumes: [volume] }));
    expect(screen.queryByRole("region", { name: "Backups" })).toBeNull();
    expect(screen.queryByText(/^Used by/)).toBeNull();
});

it("opens an App that never deployed on its settings, and a deployed one on its overview", () => {
    renderTabs("overview", createTestApp(), { everDeployed: false });
    expect(mocks.fallback).toBe("settings");
    cleanup();
    renderTabs("overview", createTestApp());
    expect(mocks.fallback).toBe("overview");
});

const sectionTitles = () => screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
const showAll = () => fireEvent.click(screen.getByRole("button", { name: /^Show all settings/ }));
const filter = (query: string) =>
    fireEvent.change(screen.getByLabelText("Filter settings"), { target: { value: query } });

it("has Overview, Deployments, Logs, Variables and Settings, and opens the overview for any other tab", () => {
    renderTabs("networking", createTestApp());
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
        "Overview",
        "Deployments",
        "Logs",
        "Variables",
        "Settings",
    ]);
    expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe("true");
    cleanup();
    renderTabs("connect", createTestApp());
    expect(screen.queryByRole("tab", { name: "Connect" })).toBeNull();
});

it("connects to databases with credentials only for writers", () => {
    renderTabs("connect", createTestApp({ appType: "POSTGRES" }));
    expect(text("Credentials")).toBeTruthy();
    // Public access sits under the tunnel it is the fallback for.
    expect(text("Public access (editable)")).toBeTruthy();
    cleanup();
    renderTabs("connect", createTestApp({ appType: "POSTGRES" }), { role: RolePermissionEnum.READ });
    expect(text("Credentials")).toBeNull();
    expect(text("Connection details are private")).toBeTruthy();
});

it("gives a GitHub App the 11 sections of App settings in the ADR's order", () => {
    renderTabs("settings", createTestApp({ sourceType: "GITHUB" }));
    expect(sectionTitles()).toEqual([
        "Source",
        "Build",
        "Deploy",
        "Scale",
        "Networking",
        "Access",
        "Health check",
        "Storage",
        "Cron jobs",
        "Previews",
        "Danger zone",
    ]);
    for (const content of [
        "Source",
        "Build config",
        "Container config",
        "Pre-deploy step",
        "Git automation",
        "Scale card",
        "Domains list",
        "Private ports",
        "Protection",
        "Health check",
        "Volumes",
        "Backups",
        "Cron jobs list",
        "Previews",
    ])
        expect(text(`${content} (editable)`)).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Public networking" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Private networking" })).toBeTruthy();
    expect(screen.getByText("Danger zone", { selector: "p" })).toBeTruthy();
});

it("keeps what few Apps need behind Show all settings, counting it", () => {
    renderTabs("settings", createTestApp({ sourceType: "GITHUB" }));
    const rare = ["Build variables", "Deploy hook URL", "TCP/UDP ports list", "Traffic protection", "Traffic rules"];
    for (const folded of rare) expect(screen.queryByText(new RegExp(`^${folded}`))).toBeNull();
    expect(screen.queryByRole("heading", { name: "File mounts" })).toBeNull();
    expect(screen.getByRole("button", { name: "Show all settings (7 more)" })).toBeTruthy();
    showAll();
    expect(text("Build variables (editable)")).toBeTruthy();
    expect(text("Deploy hook URL")).toBeTruthy();
    expect(text("TCP/UDP ports list (editable)")).toBeTruthy();
    expect(text("Traffic protection (editable)")).toBeTruthy();
    expect(text("Traffic rules (editable)")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "File mounts" })).toBeTruthy();
    expect(text("Preview variables (editable)")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show fewer settings" }));
    expect(text("Deploy hook URL")).toBeNull();
});

it("filters settings by their words and the terms of rare ones, showing the rare ones it finds", () => {
    renderTabs("settings", createTestApp({ sourceType: "GITHUB" }));
    filter("webhook");
    expect(text("Deploy hook URL")).toBeTruthy();
    expect(document.getElementById("settings-section-deploy")?.hidden).toBe(false);
    expect(document.getElementById("settings-section-scale")?.hidden).toBe(true);
    filter("tcp/udp");
    expect(text("TCP/UDP ports list (editable)")).toBeTruthy();
    expect(text("Deploy hook URL")).toBeNull();
    filter("nothing like this");
    expect(text("No settings match")).toBeTruthy();
});

it("shows a rare setting that already holds something", () => {
    renderTabs(
        "settings",
        createTestApp({
            sourceType: "GITHUB",
            buildVariableNames: ["API_URL"],
            publicPorts: [{ id: "x" }] as AppExtendedModel["publicPorts"],
        }),
    );
    expect(text("Build variables (editable)")).toBeTruthy();
    expect(text("TCP/UDP ports list (editable)")).toBeTruthy();
});

it("gives an image App no Build, and a preview App no triggers, previews or build variables", () => {
    renderTabs("settings", createTestApp());
    expect(sectionTitles()).not.toContain("Build");
    expect(sectionTitles()).not.toContain("Previews");
    showAll();
    expect(text("Build variables (editable)")).toBeNull();
    cleanup();
    renderTabs(
        "settings",
        createTestApp({ sourceType: "GITHUB", previewSourceAppId: "original", previewPullRequest: 42 }),
    );
    expect(text("Pre-deploy step (editable)")).toBeTruthy();
    expect(text("Git automation (editable)")).toBeNull();
    showAll();
    expect(text("Deploy hook URL")).toBeNull();
    expect(text("Build variables (editable)")).toBeNull();
    expect(sectionTitles()).not.toContain("Previews");
});

it("gives a database its version, networking, access, scale, health check, storage and danger zone", () => {
    renderTabs("settings", createTestApp({ appType: "POSTGRES" }));
    expect(sectionTitles()).toEqual([
        "Version",
        "Networking",
        "Access",
        "Scale",
        "Health check",
        "Storage",
        "Danger zone",
    ]);
    expect(text("Public access on Connect")).toBeTruthy();
    expect(text("Private domain")).toBeTruthy();
    expect(text("Private ports (editable)")).toBeNull();
    // A database's allowed addresses limit its public access.
    expect(text("Traffic protection (editable)")).toBeTruthy();
    expect(text("Domains list (editable)")).toBeNull();
    expect(text("Container config (editable)")).toBeNull();
    expect(text("File mounts")).toBeNull();
    expect(text("Connection pooling (editable)")).toBeNull();
    showAll();
    expect(text("Connection pooling (editable)")).toBeTruthy();
    cleanup();
    renderTabs("settings", createTestApp({ appType: "MYSQL" }));
    showAll();
    expect(text("Connection pooling (editable)")).toBeNull();
});

it("gives PostgreSQL an Extensions tab, and other databases none", () => {
    renderTabs("extensions", createTestApp({ appType: "POSTGRES" }), { role: RolePermissionEnum.READ });
    expect(text("Extensions list (read-only)")).toBeTruthy();
    cleanup();
    renderTabs("extensions", createTestApp({ appType: "MYSQL" }));
    expect(screen.queryByRole("tab", { name: "Extensions" })).toBeNull();
});

it.each([
    ["deployments", "Deployments list"],
    ["variables", "Variables (editable)"],
])("shows the %s tab", (tab, content) => {
    renderTabs(tab, createTestApp());
    expect(text(content)).toBeTruthy();
});

it("shows variables and Zeeli Vault on the Variables tab, and a database its variables and references", () => {
    renderTabs("variables", createTestApp());
    expect(text("Variables (editable)")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Zeeli Vault" })).toBeTruthy();
    cleanup();
    renderTabs("variables", createTestApp({ appType: "POSTGRES" }), { zeeliVaultLink: { id: "link" } as never });
    expect(text("Variables (editable)")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Variables" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Zeeli Vault" })).toBeNull();
    expect(screen.getByRole("region", { name: /^Other Apps read/ })).toBeTruthy();
});

it("marks the collections fastploy.yaml sets beside their titles", () => {
    renderTabs("settings", createTestApp(), {
        stackMembership: { ...stack, managedFields: ["domains"] },
        role: RolePermissionEnum.READ,
    });
    expect(text("Domains list (read-only) managing domains")).toBeTruthy();
    expect(
        screen.getByRole("heading", { name: /^Networking/ }).querySelector('[aria-label="In fastploy.yaml"]'),
    ).toBeNull();
});

it("hides writer-only settings and the danger zone from people who may not use them", () => {
    renderTabs("settings", createTestApp({ sourceType: "GITHUB" }), { stackMembership: stack });
    expect(text("Source (editable) managing replicas")).toBeTruthy();
    expect(text("Git automation (editable)")).toBeNull();
    expect(text("Previews (editable)")).toBeNull();
    cleanup();
    mocks.canDelete = false;
    renderTabs("settings", createTestApp(), { role: RolePermissionEnum.READ });
    mocks.canDelete = true;
    expect(text("Health check (read-only)")).toBeTruthy();
    showAll();
    expect(text("Deploy hook URL")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Danger zone" })).toBeNull();
});

it("gives a Stack's Environment Previews their variables under Previews", () => {
    renderTabs("settings", createTestApp({ sourceType: "GITHUB" }), { stackMembership: { ...stack, previews: true } });
    expect(sectionTitles()).toContain("Previews");
    expect(text("Preview variables (editable) managing replicas")).toBeTruthy();
});

it("marks a tab with unsaved changes and asks before leaving it", async () => {
    const openConfirmDialog = vi.fn().mockResolvedValue(false);
    useConfirmDialog.setState({ openConfirmDialog });
    renderTabs("variables", createTestApp());
    const leave = () => act(async () => fireEvent.mouseDown(screen.getByRole("tab", { name: "Settings" })));

    await leave();
    expect(openConfirmDialog).not.toHaveBeenCalled();
    expect(mocks.openTab).toHaveBeenLastCalledWith("settings", undefined);
    mocks.openTab.mockClear();

    fireEvent.change(screen.getByLabelText("Vault key"), { target: { value: "API_KEY" } });
    expect(screen.getByRole("tab", { name: /^Variables.*Unsaved changes$/ })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("1 unsaved change");
    await leave();
    expect(openConfirmDialog).toHaveBeenCalledTimes(1);
    expect(mocks.openTab).not.toHaveBeenCalled();

    openConfirmDialog.mockResolvedValue(true);
    await leave();
    expect(mocks.openTab).toHaveBeenLastCalledWith("settings", undefined);
});
