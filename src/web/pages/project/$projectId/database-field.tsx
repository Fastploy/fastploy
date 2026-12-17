import { IconAlertTriangleFilled } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { appContracts } from "@/shared/contracts/app";
import { formatBytes, formatBytesOf, formatMegabytes } from "@/shared/format/number";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { Progress } from "@/web/components/ui/progress";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { USAGE_LEVELS, usageTone } from "@/web/lib/utils/usage-tone.utils";
import { scheduleSummary } from "@/web/pages/backups/backup-view.utils";
import { useAppBackups } from "./canvas-facts";
import { diskFill, latestBackup, measuresMemory, volumeLabel } from "./canvas-node.utils";
import { NodeHint } from "./node-hint";

/** Usage is a sample, read again on this interval while the canvas is open. */
const USAGE_REFRESH_MS = 60_000;
const MB = 1024 * 1024;

/** One measure as the card draws it, such as "4.2 of 20 GB", above a thin bar, amber or red as it fills. */
function MeterLine({
    levels,
    label,
    icon,
    used,
    capacity,
    text,
}: {
    levels: { warn: number; critical: number };
    label: string;
    icon: ReactNode;
    used: number;
    capacity: number;
    text?: string;
}) {
    const share = capacity > 0 ? Math.min(100, (used / capacity) * 100) : 0;
    return (
        <>
            <div className="nf-line">
                {icon}
                <span className="tabular-nums">{text ?? formatBytesOf(used, capacity)}</span>
            </div>
            <Progress value={share} tone={usageTone(share, levels)} aria-label={label} />
        </>
    );
}

/** How full the database's own Volumes are, from the Compute's last report; undefined before one arrives. */
function useDiskFill(app: AppExtendedModel) {
    const { data } = useApiQuery(
        appContracts.getVolumeUsage,
        { query: { computeId: app.environment.computeId } },
        { refetchInterval: USAGE_REFRESH_MS },
    );
    return diskFill(app.id, data);
}

/** An in-memory database's memory and its limit while it runs; undefined without a limit to measure against. */
function useMemoryUse(app: AppExtendedModel) {
    const running = useAppStatus((state) => (state.appStatus.get(app.id)?.readyReplicas ?? 0) > 0);
    const limit = app.memoryLimit ? app.memoryLimit * MB : undefined;
    const { data } = useApiQuery(
        appContracts.getAppResources,
        { params: { appId: app.id } },
        { refetchInterval: USAGE_REFRESH_MS, enabled: running && limit !== undefined },
    );
    if (!limit || !data || !running) return undefined;
    return { used: data.ramAbsolutBytes, capacity: limit };
}

function DiskLine({ app }: { app: AppExtendedModel }) {
    const fill = useDiskFill(app);
    if (!fill) return null;
    return (
        <MeterLine
            levels={USAGE_LEVELS.diskPercent}
            label="Disk used"
            icon={<ProductIcon.disk aria-hidden="true" />}
            used={fill.used}
            capacity={fill.capacity}
        />
    );
}

function MemoryLine({ app }: { app: AppExtendedModel }) {
    const use = useMemoryUse(app);
    if (!use) return null;
    return (
        <MeterLine
            levels={USAGE_LEVELS.ramPercent}
            label="Memory used"
            icon={<ProductIcon.memory aria-hidden="true" />}
            used={use.used}
            capacity={use.capacity}
            // Memory names both units, "182 MB of 512 MB", as the design writes it.
            text={`${formatBytes(use.used)} of ${formatBytes(use.capacity)}`}
        />
    );
}

/** The disk a database uses, such as "4.2 GB", from the Compute's last report; until one arrives, its Volumes' size. */
function DiskUsed({ app }: { app: AppExtendedModel }) {
    const fill = useDiskFill(app);
    if (fill) return <span className="tabular-nums">{formatBytes(fill.used)}</span>;
    const size = app.appVolumes.reduce((sum, { size }) => sum + size, 0);
    return size ? <span className="tabular-nums">{formatMegabytes(size)}</span> : null;
}

/** The memory an in-memory database uses while it runs, such as "182 MB"; otherwise nothing. */
function MemoryUsed({ app }: { app: AppExtendedModel }) {
    const use = useMemoryUse(app);
    return use ? <span className="tabular-nums">{formatBytes(use.used)}</span> : null;
}

/** What a database's phone card ends with: the memory an in-memory engine uses, else the disk it uses. */
export function DatabaseUsed({ app }: { app: AppExtendedModel }) {
    return measuresMemory(app) ? <MemoryUsed app={app} /> : <DiskUsed app={app} />;
}

/** When its last Backup finished, with the schedule on hover; a database without a schedule says it has none. */
function BackupLine({ app }: { app: AppExtendedModel }) {
    const backup = latestBackup(useAppBackups(app.id));
    if (!backup)
        return (
            <div className="nf-line muted">
                <IconAlertTriangleFilled aria-hidden="true" />
                <span>No Backups</span>
            </div>
        );
    const volume = backup.kind === "VOLUME" && app.appVolumes.find(({ id }) => id === backup.volumeId);
    return (
        <NodeHint label={scheduleSummary(backup)}>
            <div className="nf-line muted">
                <ProductIcon.backup aria-hidden="true" />
                <span>
                    {backup.lastBackupAt ? (
                        <RelativeTime at={backup.lastBackupAt} short lead="Backed up" />
                    ) : (
                        "Not backed up yet"
                    )}
                    {volume && ` · ${volumeLabel(volume)}`}
                </span>
            </div>
        </NodeHint>
    );
}

/** A database's card field: how full it is, then whether it is backed up. */
export function DatabaseField({ app }: { app: AppExtendedModel }) {
    return (
        <div className="node-field">
            {measuresMemory(app) ? <MemoryLine app={app} /> : <DiskLine app={app} />}
            <BackupLine app={app} />
        </div>
    );
}
