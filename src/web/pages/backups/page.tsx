import { IconArchive as ArchiveIcon } from "@tabler/icons-react";
import type { OutputOf } from "@/shared/api/client";
import { backupsContracts } from "@/shared/contracts/app/backups";
import { BACKUP_ENGINE_BY_APP_TYPE } from "@/shared/model/backup-policy-edit.model";
import type { BackupPolicyRow } from "@/shared/model/backup-policy-row.model";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import EmptyState from "@/web/components/custom/empty-state";
import { ErrorBlock } from "@/web/components/custom/error-block";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import { Skeleton } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { NoAccess } from "@/web/lib/permissions/can";
import { type Permissions, usePermissions } from "@/web/lib/permissions/use-permissions";
import BackupsTable from "./backups-table";
import NewBackupSchedule from "./new-backup-schedule";
import type { RestoreChoice } from "./restore-into-dialog";

/** Every backup schedule of the Organization, for those with access to Backups; No access for anyone else. */
export default function BackupsPage() {
    const { permissions } = usePermissions();
    if (permissions && !permissions.can.accessBackups) return <NoAccess />;
    return (
        <PageShell>
            <BreadcrumbSetter items={[{ name: "Backups", url: "/backups" }]} />
            <Backups permissions={permissions} />
        </PageShell>
    );
}

function Backups({ permissions }: { permissions?: Permissions }) {
    const list = useApiQuery(backupsContracts.listBackups);
    if (list.data) return <BackupsContent data={list.data} permissions={permissions} />;
    return (
        <>
            <PageHeader title="Backups" />
            {list.error ? (
                <ErrorBlock presentation={presentFailure(list.error)} />
            ) : (
                <Skeleton className="h-40 w-full" />
            )}
        </>
    );
}

function BackupsContent({
    data: { rows, apps, storageConnections },
    permissions,
}: {
    data: OutputOf<typeof backupsContracts.listBackups>;
    permissions?: Permissions;
}) {
    const isAdmin = permissions?.can.manageOrganization ?? false;
    /** Backups change with their App; those of a deleted one only by an admin. */
    const canChange = ({ appId, projectId }: BackupPolicyRow) =>
        appId ? (permissions?.canWriteApp(appId, projectId) ?? false) : isAdmin;
    const newSchedule = <NewBackupSchedule apps={apps} storageConnections={storageConnections} isAdmin={isAdmin} />;
    return (
        <>
            <PageHeader title="Backups" actions={rows.length > 0 && newSchedule} />
            {rows.length === 0 ? (
                <EmptyState
                    icon={ArchiveIcon}
                    title="No Backup schedules"
                    description={emptyRequirement(storageConnections.length > 0, apps.length > 0, isAdmin)}
                    action={apps.length > 0 || storageConnections.length === 0 ? newSchedule : undefined}
                />
            ) : (
                <BackupsTable data={rows} restoreInto={apps.flatMap(restoreChoices)} canChange={canChange} />
            )}
        </>
    );
}

/** An App a person may change takes Backups into its database and into each Volume of its own that has an image. */
function restoreChoices(app: OutputOf<typeof backupsContracts.listBackups>["apps"][number]): RestoreChoice[] {
    const place = `${app.project.name} / ${app.environment.name}`;
    const engine = BACKUP_ENGINE_BY_APP_TYPE[app.appType];
    const volumes = app.appVolumes.filter(({ sharedVolumeId, serverId }) => !sharedVolumeId && serverId);
    return [
        ...(engine ? [{ id: app.id, name: app.name, place, takes: engine }] : []),
        ...volumes.map(({ id, containerMountPath }) => ({
            id,
            name: `${app.name} ${containerMountPath}`,
            place,
            takes: "VOLUME",
        })),
    ];
}

/**
 * What has to happen before the first schedule, if anything. Storage is empty only when Fastploy Backups is
 * not offered here and no own storage was added, and only an admin can add it.
 */
function emptyRequirement(hasStorage: boolean, hasBackupableApps: boolean, isAdmin: boolean) {
    if (!hasStorage) return isAdmin ? "Choose where Backups are stored first." : "Ask an admin to add storage.";
    return hasBackupableApps ? undefined : "Add a database or a Volume to an App first.";
}
