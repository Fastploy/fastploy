import {
    IconAlertTriangleFilled,
    IconArrowsMaximize,
    IconBinaryTreeFilled,
    IconClockFilled,
    IconFileCodeFilled,
    IconGitPullRequest,
    IconLockFilled,
    IconTagFilled,
} from "@tabler/icons-react";
import { isConfiguredSource, isGitSource } from "@/shared/utils/git-source.utils";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { RareSetting } from "@/web/components/custom/settings-filter";
import type { SettingsSectionItem } from "@/web/components/custom/settings-sections";
import { HelpHint } from "@/web/components/ui/help-hint";
import HealthCheckSettings from "./advanced/health-check-settings";
import { AppDangerZone } from "./app-action-buttons";
import type { AppTabProps } from "./app-settings.types";
import ConnectionPooling from "./database/connection-pooling";
import PostgresVersion from "./database/postgres-version";
import GeneralAppBranch from "./general/app-branch";
import GeneralAppBuildConfig from "./general/app-build-config";
import GeneralAppContainerConfig from "./general/app-container-config";
import GeneralAppResourceLimits from "./general/app-resource-limits";
import GeneralAppSource from "./general/app-source";
import GitAutomation from "./general/git-automation";
import PreDeployStep from "./general/pre-deploy-step";
import Previews, { PreviewVariables } from "./general/previews";
import { Subsection } from "./general/setting-fields";
import JobsTab from "./jobs/jobs-tab";
import { FileMark } from "./managed-by-file";
import AppDomainsList from "./networking/domains";
import PrivateNetworking, { PrivateDomain } from "./networking/private-networking";
import ProtectionSettings from "./networking/protection-settings";
import { PublicAccessPointer } from "./networking/public-access";
import PublicPortsCard from "./networking/public-ports";
import TrafficProtectionSettings from "./networking/traffic-protection-settings";
import TrafficRules from "./networking/traffic-rules";
import DeployHookInfo from "./overview/deploy-hook";
import BuildVariables from "./variables/build-variables";
import FileMount from "./volumes/file-mount";
import StorageList from "./volumes/storages";
import VolumeBackupList from "./volumes/volume-backup";

type Section = SettingsSectionItem | false | undefined;

/** Whether the App gets pull request previews of its own: a GitHub App that no fastploy.yaml declares. */
const ownPreviews = ({ app, stackMembership }: Pick<AppTabProps, "app" | "stackMembership">) =>
    app.sourceType === "GITHUB" && !stackMembership && !app.previewSourceAppId;

/** App settings as one scrolling page: Source, Build, Deploy, Scale, Networking, Access, Health check, Storage, Cron jobs, Previews and Danger zone, each with what most Apps need; the rest waits behind "Show all settings". A database has the sections that apply to it. */
export function appSettingsSections(props: AppTabProps): SettingsSectionItem[] {
    const sections = props.app.appType === "APP" ? appSections(props) : databaseSections(props);
    return sections.filter((section): section is SettingsSectionItem => Boolean(section));
}

function appSections(props: AppTabProps): Section[] {
    const { app, readonly } = props;
    return [
        {
            id: "source",
            title: "Source",
            mergeHeading: true,
            icon: <IconFileCodeFilled />,
            content: <Source {...props} />,
        },
        app.sourceType !== "CONTAINER" && buildSection(props),
        deploySection(props),
        scaleSection(props),
        networkingSection(props),
        accessSection(props),
        healthSection(props),
        storageSection(props),
        {
            id: "cron-jobs",
            title: "Cron jobs",
            mergeHeading: true,
            accessory: <FileMark fields={["cronJobs"]} />,
            icon: <IconClockFilled />,
            content: <JobsTab app={app} readonly={readonly} everDeployed={props.everDeployed} />,
        },
        previewsSection(props),
        dangerSection(props),
    ];
}

/** A database: its version, how it is reached and who may reach it, what it reserves, its data, and deleting it. */
function databaseSections(props: AppTabProps): Section[] {
    return [
        {
            id: "source",
            title: "Version",
            mergeHeading: true,
            icon: <IconTagFilled />,
            content: (
                <>
                    {props.app.appType === "POSTGRES" && <PostgresVersion app={props.app} readonly={props.readonly} />}
                    <Source {...props} />
                </>
            ),
        },
        databaseNetworkingSection(props),
        accessSection(props),
        scaleSection(props),
        healthSection(props),
        storageSection(props),
        dangerSection(props),
    ];
}

/** A Git App's branch is its own setting beside the repository, except a preview's, which follows its pull request. */
function Source({ app, readonly, ...props }: AppTabProps) {
    const branch = isGitSource(app.sourceType) && isConfiguredSource(app) && !app.previewSourceAppId;
    return (
        <>
            <GeneralAppSource
                readonly={readonly}
                app={app}
                gitSshPublicKey={props.gitSshPublicKey}
                registryConnections={props.registryConnections}
                gitConnections={props.gitConnections}
                githubInstallations={props.githubInstallations}
                variables={props.variables.form}
                branchApart={branch}
            />
            {branch && <GeneralAppBranch app={app} readonly={readonly} />}
        </>
    );
}

/** How the App is built; the variables a build reads besides the automatic ones are rare. */
function buildSection({ app, readonly, variables, zeeliVaultLink }: AppTabProps): SettingsSectionItem {
    // A preview builds with its App's list.
    const ownBuildVariables = isGitSource(app.sourceType) && !app.previewSourceAppId;
    return {
        id: "build",
        title: "Build",
        mergeHeading: true,
        icon: <ProductIcon.build />,
        content: (
            <>
                <GeneralAppBuildConfig readonly={readonly} app={app} />
                {ownBuildVariables && (
                    <RareSetting terms="Used at build, build variables" set={app.buildVariableNames.length > 0}>
                        <Subsection
                            title="Used at build"
                            mergeHeading
                            accessory={<FileMark fields={["buildVariableNames"]} />}
                        >
                            <BuildVariables
                                app={app}
                                variableNames={variables.names}
                                vaultLinked={!!zeeliVaultLink}
                                readonly={readonly}
                            />
                        </Subsection>
                    </RareSetting>
                )}
            </>
        ),
    };
}

/**
 * How the App starts and what runs before each deploy, then what starts a deploy: a push, with its watch paths, and the
 * Deploy hook.
 */
function deploySection(props: AppTabProps): SettingsSectionItem {
    const { app, readonly, role, writable, pushDeploySiblings } = props;
    // A preview deploys with its pull request.
    const triggers = !app.previewSourceAppId;
    return {
        id: "deploy",
        title: "Deploy",
        icon: <ProductIcon.deployment />,
        content: (
            <>
                <GeneralAppContainerConfig readonly={readonly} app={app} privilegedAllowed={props.privilegedAllowed} />
                <PreDeployStep readonly={readonly} app={app} />
                {triggers && ownPreviews(props) && (
                    <GitAutomation readonly={readonly} app={app} pushDeploySiblings={pushDeploySiblings} />
                )}
                {triggers && !readonly && (
                    <RareSetting terms="Deploy hook, webhook" set={writable?.hasDeployHook}>
                        <Subsection title="Deploy hook" mergeHeading>
                            <DeployHookInfo role={role} app={app} hasDeployHook={writable?.hasDeployHook ?? false} />
                        </Subsection>
                    </RareSetting>
                )}
            </>
        ),
    };
}

/** Replicas, then the CPU and memory each one gets. */
function scaleSection({ app, readonly, serverCount }: AppTabProps): SettingsSectionItem {
    return {
        id: "scale",
        title: "Scale",
        mergeHeading: true,
        icon: <IconArrowsMaximize />,
        content: <GeneralAppResourceLimits readonly={readonly} app={app} serverCount={serverCount} />,
    };
}

/**
 * How the App is reached. Public networking: its domains, and the rare TCP/UDP ports. Private networking: its private
 * domain and the ports other Apps of the Environment reach.
 */
function networkingSection({ app, readonly, stackMembership }: AppTabProps): SettingsSectionItem {
    return {
        id: "networking",
        title: "Networking",
        icon: <IconBinaryTreeFilled />,
        content: (
            <>
                <Subsection title="Public networking">
                    <AppDomainsList readonly={readonly} app={app} />
                    <RareSetting terms="TCP/UDP ports, public ports" set={app.publicPorts.length > 0}>
                        <Subsection
                            title="TCP/UDP ports"
                            mergeHeading
                            accessory={<HelpHint>For non-HTTP traffic like SFTP or game servers.</HelpHint>}
                        >
                            <PublicPortsCard readonly={readonly} app={app} />
                        </Subsection>
                    </RareSetting>
                </Subsection>
                <Subsection title="Private networking">
                    <PrivateNetworking readonly={readonly} app={app} serviceName={stackMembership?.serviceName} />
                </Subsection>
            </>
        ),
    };
}

/** A database: its private domain, whether it is open (set on Connect), then the rare connection pooling. */
function databaseNetworkingSection({ app, readonly, stackMembership }: AppTabProps): SettingsSectionItem {
    return {
        id: "networking",
        title: "Networking",
        icon: <IconBinaryTreeFilled />,
        content: (
            <>
                <PrivateDomain app={app} serviceName={stackMembership?.serviceName} />
                <PublicAccessPointer app={app} />
                {app.appType === "POSTGRES" && (
                    <RareSetting terms="Connection pooling, PgBouncer, pooler" set={app.connectionPooling}>
                        <Subsection title="Connection pooling" mergeHeading>
                            <ConnectionPooling readonly={readonly} app={app} />
                        </Subsection>
                    </RareSetting>
                )}
            </>
        ),
    };
}

/** Who reaches the App: its protection, then the rare traffic protection and traffic rules. */
function accessSection({ app, readonly }: AppTabProps): SettingsSectionItem {
    const isApp = app.appType === "APP";
    const rules = (
        <RareSetting terms="Traffic rules, allowed addresses, block">
            <Subsection title="Traffic rules" mergeHeading>
                <TrafficRules readonly={readonly} app={app} />
            </Subsection>
        </RareSetting>
    );
    const trafficProtection = <TrafficProtectionSettings readonly={readonly} app={app} />;
    return {
        id: "access",
        title: "Access",
        mergeHeading: true,
        icon: <IconLockFilled />,
        content: isApp ? (
            <>
                <ProtectionSettings readonly={readonly} app={app} />
                <RareSetting terms="Traffic protection, rate limit">
                    <Subsection title="Traffic protection" mergeHeading>
                        {trafficProtection}
                    </Subsection>
                </RareSetting>
                {rules}
            </>
        ) : (
            <>
                {trafficProtection}
                {rules}
            </>
        ),
    };
}

function healthSection({ app, readonly }: AppTabProps): SettingsSectionItem {
    return {
        id: "health",
        title: "Health check",
        mergeHeading: true,
        icon: <ProductIcon.healthCheck />,
        content: <HealthCheckSettings readonly={readonly} app={app} />,
    };
}

/** Volumes and their Backups; an App's rare file mounts. */
function storageSection({
    app,
    readonly,
    writable,
    storageConnections,
    volumeBackups,
}: AppTabProps): SettingsSectionItem {
    const fileMounts = writable?.fileMounts;
    return {
        id: "storage",
        title: "Storage",
        mergeHeading: true,
        accessory: <FileMark fields={["appVolumes"]} />,
        icon: <ProductIcon.volume />,
        content: (
            <>
                <StorageList readonly={readonly} app={app} />
                <VolumeBackupList
                    readonly={readonly}
                    app={app}
                    storageConnections={storageConnections}
                    volumeBackups={volumeBackups}
                />
                {app.appType === "APP" && (
                    <RareSetting terms="File mounts, config file" set={(fileMounts?.length ?? 0) > 0}>
                        <Subsection title="File mounts" mergeHeading>
                            <FileMount app={app} fileMounts={fileMounts} />
                        </Subsection>
                    </RareSetting>
                )}
            </>
        ),
    };
}

/** Pull request previews of a GitHub App of its own, and the variables previews get instead of the App's. */
function previewsSection(props: AppTabProps): SettingsSectionItem | undefined {
    const { app, readonly, previews, stackMembership } = props;
    const own = ownPreviews(props);
    if (!own && !stackMembership?.previews) return undefined;
    const variables = (
        <PreviewVariables
            app={app}
            readonly={readonly}
            variables={previews.variables}
            description={
                stackMembership?.previews
                    ? `Environment Previews of ${stackMembership.stackName} get these instead of this App's variables.`
                    : "Pull request previews get these instead of this App's variables."
            }
        />
    );
    return {
        id: "previews",
        title: "Previews",
        mergeHeading: own,
        icon: <IconGitPullRequest />,
        content: own ? (
            <>
                <Previews app={app} readonly={readonly} {...previews} />
                <RareSetting terms="Preview variables" set={previews.variables.names.length > 0}>
                    <Subsection title="Preview variables" mergeHeading>
                        {variables}
                    </Subsection>
                </RareSetting>
            </>
        ) : (
            variables
        ),
    };
}

function dangerSection({ app, canDelete, stackMembership }: AppTabProps): SettingsSectionItem | undefined {
    if (!canDelete) return undefined;
    return {
        id: "danger",
        title: "Danger zone",
        mergeHeading: true,
        icon: <IconAlertTriangleFilled />,
        content: <AppDangerZone app={app} managedBy={stackMembership?.stackName} />,
    };
}
