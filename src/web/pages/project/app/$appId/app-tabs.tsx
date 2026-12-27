import { useLocation } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { RolePermissionEnum } from "@/shared/model/role-extended.model";
import EmptyState from "@/web/components/custom/empty-state";
import { SettingsFormGroup } from "@/web/components/custom/settings-form-group";
import { confirmDiscardUnsavedChanges } from "@/web/components/custom/settings-form-group.utils";
import { SettingsSections } from "@/web/components/custom/settings-sections";
import { ScrollArea, ScrollBar } from "@/web/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/web/components/ui/tabs";
import { useTabNavigation } from "@/web/lib/hooks/use-tab-navigation";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import type { AppTabProps } from "./app-settings.types";
import { appSettingsSections } from "./app-settings-sections";
import AppSummary from "./app-summary";
import DbCredentials from "./connect/db-credentials";
import PostgresExtensions from "./database/postgres-extensions";
import { ManagedFileProvider } from "./managed-by-file";
import PublicAccess from "./networking/public-access";
import AppStatusSummary, { ConnectionMark, UsedBy } from "./overview/app-status";
import { DatabaseServer } from "./overview/database-server";
import BuildsTab from "./overview/deployments";
import Logs from "./overview/logs";
import MonitoringTab from "./overview/monitoring-app";
import { ServerLoss } from "./overview/server-loss";
import EnvEdit from "./variables/env-edit";
import { OtherAppsRead } from "./variables/other-apps-read";
import ZeeliVaultSelection from "./variables/zeeli-vault-selection";
import VolumeBackupList from "./volumes/volume-backup";

type AppTabsProps = Omit<AppTabProps, "readonly" | "canDelete">;

type TabProps = AppTabProps;

/** One App's tabs, shared by the canvas panel and the App page: each tab is one rail of sections. */
export default function AppTabs(props: AppTabsProps) {
    const {
        app,
        role,
        everDeployed,
        stackMembership,
        zeeliVaultLink,
        undeployed,
        undeployedNeedsBuild,
        undeployedProblem,
        runningCommit,
    } = props;
    // An App that has never deployed has nothing to monitor, so its panel opens where the work is.
    const [requestedTab, openTab] = useTabNavigation(everDeployed ? "overview" : "settings");
    const [unsavedTab, setUnsavedTab] = useState<string>();
    const { permissions } = usePermissions();
    const tabProps: TabProps = {
        ...props,
        readonly: role !== RolePermissionEnum.READWRITE,
        canDelete: permissions?.canDeleteApp(app.projectId) === true,
    };
    const openSection = useLocation({ select: (location) => location.hash }) || undefined;
    const tabs = appTabs(tabProps, openSection);
    const tabName = tabs.some(({ id }) => id === requestedTab) ? requestedTab : "overview";
    // Only the open tab is mounted, so leaving it with unsaved changes would drop them: ask first.
    const switchTab = async (tab: string, section?: string) => {
        if (tab === tabName || (await confirmDiscardUnsavedChanges())) openTab(tab, section);
    };

    return (
        <ManagedFileProvider membership={stackMembership ?? undefined}>
            <div className="space-y-4">
                <AppSummary
                    app={app}
                    vaultLink={zeeliVaultLink}
                    undeployed={undeployed}
                    needsBuild={undeployedNeedsBuild}
                    problem={undeployedProblem}
                    runningCommit={runningCommit}
                    tab={tabName}
                    onOpenTab={(tab, section) => void switchTab(tab, section)}
                    previewSource={props.previewSource}
                    serviceName={stackMembership?.serviceName}
                />
                <Tabs value={tabName} onValueChange={(tab) => void switchTab(tab)} className="space-y-6">
                    {/* Radix pins the scroll area to `position: relative` inline, so the sticky wrapper sits outside it. */}
                    <div data-app-tabs-nav>
                        <ScrollArea>
                            <TabsList>
                                {tabs.map(({ id, label }) => (
                                    <TabsTrigger key={id} value={id}>
                                        {label}
                                        {unsavedTab === id && <UnsavedMark />}
                                    </TabsTrigger>
                                ))}
                            </TabsList>
                            <ScrollBar orientation="horizontal" />
                        </ScrollArea>
                    </div>
                    {tabs.map(({ id, content }) => (
                        <TabsContent key={id} value={id}>
                            <SettingsFormGroup
                                onDirtyChange={(count) =>
                                    setUnsavedTab((current) => (count > 0 ? id : current === id ? undefined : current))
                                }
                            >
                                {content}
                            </SettingsFormGroup>
                        </TabsContent>
                    ))}
                </Tabs>
            </div>
        </ManagedFileProvider>
    );
}

/** The dot on a tab whose settings have unsaved changes. */
function UnsavedMark() {
    return (
        <span className="size-1.5 rounded-full bg-warning" title="Unsaved changes">
            <span className="sr-only">Unsaved changes</span>
        </span>
    );
}

type AppTab = { id: string; label: string; content: ReactNode };

/** Overview, Deployments, Logs, Variables and Settings; Connect for databases and Extensions for PostgreSQL before Settings. */
function appTabs(props: TabProps, openSection?: string): AppTab[] {
    const { app } = props;
    const tabs: (AppTab | false)[] = [
        { id: "overview", label: "Overview", content: <OverviewTab {...props} /> },
        { id: "deployments", label: "Deployments", content: <BuildsTab role={props.role} app={app} /> },
        { id: "logs", label: "Logs", content: <Logs role={props.role} app={app} /> },
        { id: "variables", label: "Variables", content: variablesTab(props) },
        app.appType !== "APP" && {
            id: "connect",
            label: "Connect",
            content: <ConnectTab app={app} readonly={props.readonly} />,
        },
        // One list, so no section heading repeats the tab's name.
        app.appType === "POSTGRES" && {
            id: "extensions",
            label: "Extensions",
            content: <PostgresExtensions app={app} readonly={props.readonly} />,
        },
        {
            id: "settings",
            label: "Settings",
            content: <SettingsSections sections={appSettingsSections(props)} openSection={openSection} compact />,
        },
    ];
    return tabs.filter((tab): tab is AppTab => Boolean(tab));
}

/**
 * What is true now, then how much it uses: the Replicas, the usage under them, then how the App is reached. A
 * database's Backups follow, with Back up now and its restores, as its Storage settings hold them too, then the Apps
 * that use it.
 */
function OverviewTab(props: TabProps) {
    const { app, everDeployed, connectsTo, usedBy, projectApps, readonly, stackMembership } = props;
    return (
        <div className="space-y-7">
            {app.appVolumes.length > 0 && <ServerLoss appId={app.id} appName={app.name} readonly={readonly} />}
            <AppStatusSummary
                app={app}
                everDeployed={everDeployed}
                connectsTo={connectsTo}
                projectApps={projectApps}
                readonly={readonly}
                serviceName={stackMembership?.serviceName}
                usage={everDeployed ? <MonitoringTab app={app} /> : <NoUsageYet />}
            />
            {app.appType !== "APP" && <DatabaseServer appId={app.id} appName={app.name} readonly={readonly} />}
            {app.appType !== "APP" && app.appVolumes.length > 0 && (
                <FlatSection label="Backups">
                    <VolumeBackupList
                        app={app}
                        readonly={readonly}
                        storageConnections={props.storageConnections}
                        volumeBackups={props.volumeBackups}
                    />
                </FlatSection>
            )}
            {app.appType !== "APP" && <UsedBy app={app} usedBy={usedBy} projectApps={projectApps} />}
        </div>
    );
}

/** Usage before the first Deployment, when no Replica has ever run: one line where the charts will be. */
function NoUsageYet() {
    return (
        <section className="sp-section" aria-labelledby="app-usage-title">
            <div className="sp-heading">
                <h3 id="app-usage-title">Usage</h3>
            </div>
            <p className="text-copy-13 text-muted-foreground">Available after the first deploy.</p>
        </section>
    );
}

/** The Variables tab: the variables to read, then the Zeeli Vault keys an App receives or what a database offers. */
function variablesTab(props: TabProps): ReactNode {
    const {
        app,
        readonly,
        variables,
        zeeliVaultLink,
        previewSource,
        connectsTo,
        projectApps = [],
        undeployedVariables,
    } = props;
    // A reference to another App shows that App's mark, as the canvas draws it.
    const referenceMark = (name: string) => {
        const connection = connectsTo.find((each) => each.variables.includes(name));
        return connection && <ConnectionMark connection={connection} projectApps={projectApps} />;
    };
    const edit = (
        <EnvEdit
            readonly={readonly}
            app={app}
            variables={variables}
            previewSource={previewSource}
            referenceMark={referenceMark}
            staged={undeployedVariables}
            headless
            browse
        />
    );
    // Databases never receive Zeeli Vault values; they offer reference variables instead.
    if (app.appType !== "APP")
        return (
            <>
                {edit}
                <OtherAppsRead app={app} />
            </>
        );
    return (
        <>
            {edit}
            <FlatSection label="Zeeli Vault">
                <ZeeliVaultSelection
                    app={app}
                    link={zeeliVaultLink}
                    variableNames={variables.names}
                    readonly={readonly}
                />
            </FlatSection>
        </>
    );
}

/** Credentials are secrets, so only people who can change the database see them. */
function ConnectTab({ app, readonly }: { app: AppExtendedModel; readonly: boolean }) {
    if (readonly)
        return (
            <EmptyState
                title="Connection details are private"
                description="People who can change this database see them here."
            />
        );
    return (
        <>
            <DbCredentials app={app} />
            <PublicAccess app={app} readonly={readonly} />
        </>
    );
}

/** A settings card shown as one of the panel's sections: no box, no inset, its title the section's small heading. */
function FlatSection({ label, children }: { label: string; children: ReactNode }) {
    return (
        <section
            aria-label={label}
            className="sp-section sp-flat [&>[data-slot=card]>*>[data-slot=card-content]]:px-0 [&>[data-slot=card]>[data-slot=card-content]]:px-0 [&>[data-slot=card]>[data-slot=card-footer]]:px-0 [&>[data-slot=card]>[data-slot=card-header]]:px-0 [&>[data-slot=card]>[data-slot=card-header]]:pt-0"
        >
            {children}
        </section>
    );
}
