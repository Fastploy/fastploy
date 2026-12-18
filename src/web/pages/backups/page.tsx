import { IconArchiveFilled as ArchiveIcon, IconChevronRight } from "@tabler/icons-react";
import { type ReactNode, useMemo } from "react";
import type { OutputOf } from "@/shared/api/client";
import { backupsContracts } from "@/shared/contracts/app/backups";
import type { BackupPolicyRow } from "@/shared/model/backup-policy-row.model";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import EmptyState from "@/web/components/custom/empty-state";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { Link } from "@/web/components/ui/link";
import { Skeleton } from "@/web/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { NoAccess } from "@/web/lib/permissions/can";
import { type Permissions, usePermissions } from "@/web/lib/permissions/use-permissions";
import { backupsHeadline, recentFailures, restoreDatabasesOf } from "./backup-view.utils";
import BackupsTable from "./backups-table";
import NewBackupSchedule from "./new-backup-schedule";

/** Every backup schedule of the Organization, for those with access to Backups; No access for anyone else. */
export default function BackupsPage() {
    const { permissions } = usePermissions();
    if (permissions && !permissions.can.accessBackups) return <NoAccess />;
    return (
        <div className="backups">
            <BreadcrumbSetter items={[{ name: "Backups", url: "/backups" }]} />
            <Backups permissions={permissions} />
        </div>
    );
}

function Backups({ permissions }: { permissions?: Permissions }) {
    const list = useApiQuery(backupsContracts.listBackups);
    if (list.data) return <BackupsContent data={list.data} permissions={permissions} />;
    return (
        <>
            <BackupsHead title="Backups" description={"\u00a0"} />
            {list.error ? (
                <ErrorBlock presentation={presentFailure(list.error)} />
            ) : (
                <Skeleton className="h-40 w-full" />
            )}
        </>
    );
}

function BackupsContent({
    data: { rows, apps, storageConnections, environments },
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
    const appsById = useMemo(() => Object.fromEntries(apps.map((app) => [app.id, app])), [apps]);
    if (rows.length === 0)
        return (
            <>
                <BackupsHead title="Backups" />
                <EmptyState
                    icon={ArchiveIcon}
                    title="No Backup schedules"
                    description={emptyRequirement(storageConnections.length > 0, apps.length > 0, isAdmin)}
                    action={apps.length > 0 || storageConnections.length === 0 ? newSchedule : undefined}
                />
            </>
        );
    return (
        <>
            <BackupsHead
                title={backupsHeadline(rows, apps, { seesEveryApp: isAdmin })}
                description={<BackupsSummary rows={rows} />}
                actions={newSchedule}
            />
            <BackupsTable
                data={rows}
                databases={restoreDatabasesOf(apps)}
                environments={environments}
                canChange={canChange}
                apps={appsById}
            />
            <StorageFoot storage={storageConnections} isAdmin={isAdmin} />
        </>
    );
}

/** The design's page head: the headline, the line under it and the new schedule action. */
function BackupsHead({ title, description, actions }: { title: string; description?: ReactNode; actions?: ReactNode }) {
    return (
        <div className="page-head">
            <div className="min-w-0">
                <h1>{title}</h1>
                {description && <div className="sub">{description}</div>}
            </div>
            {actions && <div className="actions">{actions}</div>}
        </div>
    );
}

/**
 * The line under the title: when the last Backup was, how many schedules run and how many are kept from deleted Apps,
 * as the list groups them, and the failures among those listed.
 */
function BackupsSummary({ rows }: { rows: BackupPolicyRow[] }) {
    const { formatDateTime } = useDateFormat();
    const latest = rows
        .flatMap(({ runs }) => runs.filter(({ status }) => status === "COMPLETED"))
        .map(({ finishedAt, createdAt }) => finishedAt ?? createdAt)
        .sort()
        .at(-1);
    const live = rows.filter(({ keptUntil }) => !keptUntil).length;
    const kept = rows.length - live;
    const { failed, total } = recentFailures(rows);
    const newest = failed[0];
    return (
        <span className="bk-sub">
            <span>
                {latest ? (
                    <>
                        Last Backup <RelativeTime at={latest} />
                    </>
                ) : (
                    "No Backup yet"
                )}
            </span>
            <span>{live === 1 ? "1 schedule" : `${live} schedules`}</span>
            {kept > 0 && <span>{kept} kept from deleted Apps</span>}
            {newest && (
                <Tooltip>
                    <TooltipTrigger asChild>
                        <button type="button" className="bk-dotted">
                            {failed.length} of the {total} Backups listed failed
                        </button>
                    </TooltipTrigger>
                    <TooltipContent>
                        {newest.policy.appName} · {formatDateTime(newest.run.createdAt)}
                        {newest.run.errorMessage && (
                            <span className="block">{newest.run.errorMessage.split("\n")[0]}</span>
                        )}
                    </TooltipContent>
                </Tooltip>
            )}
        </span>
    );
}

/** Where the Backups are stored. How full each storage is isn't something the page is told. */
function StorageFoot({ storage, isAdmin }: { storage: { id: string; name: string }[]; isAdmin: boolean }) {
    if (storage.length === 0) return null;
    return (
        <div className="bk-foot">
            <span>
                Stored on <b>{storage.map(({ name }) => name).join(", ")}</b>
            </span>
            {isAdmin && (
                <Link href="/settings/integrations" className="bk-foot-link">
                    <ProductIcon.storageConnection aria-hidden="true" /> Storage Connections
                    <IconChevronRight aria-hidden="true" />
                </Link>
            )}
        </div>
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
