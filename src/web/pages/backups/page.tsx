import { IconArchive as ArchiveIcon } from "@tabler/icons-react";
import type { OutputOf } from "@/shared/api/client";
import { backupsContracts } from "@/shared/contracts/app/backups";
import { BACKUP_ENGINE_BY_APP_TYPE } from "@/shared/model/backup-policy-edit.model";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import EmptyState from "@/web/components/custom/empty-state";
import { ErrorBlock } from "@/web/components/custom/error-block";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import { Skeleton } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { NoAccess } from "@/web/lib/permissions/can";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import BackupsTable from "./backups-table";
import NewBackupSchedule from "./new-backup-schedule";

/** Every backup schedule of the Organization, for those with access to Backups; No access for anyone else. */
export default function BackupsPage() {
    const { permissions } = usePermissions();
    if (permissions && !permissions.can.accessBackups) return <NoAccess />;
    return (
        <PageShell>
            <BreadcrumbSetter items={[{ name: "Backups", url: "/backups" }]} />
            <Backups isAdmin={permissions?.can.manageOrganization ?? false} />
        </PageShell>
    );
}

function Backups({ isAdmin }: { isAdmin: boolean }) {
    const list = useApiQuery(backupsContracts.listBackups);
    if (list.data) return <BackupsContent data={list.data} isAdmin={isAdmin} />;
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
    isAdmin,
}: {
    data: OutputOf<typeof backupsContracts.listBackups>;
    isAdmin: boolean;
}) {
    const newSchedule = <NewBackupSchedule apps={apps} storageConnections={storageConnections} isAdmin={isAdmin} />;
    // Any database a person may change can take a Backup of its engine, wherever it runs.
    const restoreDatabases = apps.flatMap((app) => {
        const engine = BACKUP_ENGINE_BY_APP_TYPE[app.appType];
        return engine
            ? [{ id: app.id, name: app.name, place: `${app.project.name} / ${app.environment.name}`, engine }]
            : [];
    });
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
                <BackupsTable data={rows} databases={restoreDatabases} />
            )}
        </>
    );
}

/**
 * What has to happen before the first schedule, if anything. Storage is empty only when Fastploy Backups is
 * not offered here and no own storage was added, and only an admin can add it.
 */
function emptyRequirement(hasStorage: boolean, hasBackupableApps: boolean, isAdmin: boolean) {
    if (!hasStorage) return isAdmin ? "Choose where Backups are stored first." : "Ask an admin to add storage.";
    return hasBackupableApps ? undefined : "Add a database or a Volume to an App first.";
}
