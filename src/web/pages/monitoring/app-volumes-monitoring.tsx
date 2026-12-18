import { IconArrowRight } from "@tabler/icons-react";
import { memo } from "react";
import { formatBytes } from "@/shared/format/number";
import { appPath } from "@/shared/utils/dashboard-paths.utils";
import { Link } from "@/web/components/ui/link";
import { cn } from "@/web/lib/utils/utils";
import { percentOf, shareTone } from "./monitoring.utils";
import { rowLimit, type VolumeUsage } from "./monitoring-tables.utils";
import { ShareMeter } from "./share-meter";
import { TableMore } from "./table-more";

type VolumesTableProps = { volumes: VolumeUsage[]; severalComputes: boolean; open: boolean; onToggle: () => void };

/** Each Volume in view, how full it is, and a way to its App's storage settings. */
export const VolumesTable = memo(function VolumesTable({
    volumes,
    severalComputes,
    open,
    onToggle,
}: VolumesTableProps) {
    const limit = rowLimit(volumes.length, 8, open, onToggle);
    return (
        <div className="table-wrap">
            <table aria-label="Volumes" className={cn("data-table m-table vols", !severalComputes && "one-compute")}>
                <thead>
                    <tr>
                        <th className="c-compute">Compute</th>
                        <th className="c-project">Project</th>
                        <th className="c-app">App</th>
                        <th className="c-path">Mount path</th>
                        <th className="c-cap">Capacity</th>
                        <th className="c-open">
                            <span className="sr-only">Open</span>
                        </th>
                    </tr>
                </thead>
                <tbody>
                    {volumes.slice(0, limit.shown).map((volume) => {
                        const share = percentOf(volume.usedBytes, volume.capacityBytes);
                        const href = appPath({
                            projectId: volume.projectId,
                            environmentId: volume.environmentId,
                            appId: volume.appId,
                            tab: "settings",
                            section: "storage",
                        });
                        return (
                            <tr key={volume.volumeId}>
                                <td className="soft c-compute">
                                    <span className="truncate" title={`Compute ${volume.computeName}`}>
                                        {volume.computeName}
                                    </span>
                                </td>
                                <td className="c-project">{volume.projectName}</td>
                                <td className="c-app">{volume.appName}</td>
                                <td className="c-path">{volume.mountPath}</td>
                                <td className="c-cap">
                                    <div className="cap">
                                        {/* Volumes take the disk's levels: both fill the same way. */}
                                        <ShareMeter share={share} tone={shareTone(share, "disk")} />
                                        <span className="tnum">
                                            {formatBytes(volume.usedBytes)} of {formatBytes(volume.capacityBytes)}
                                        </span>
                                    </div>
                                </td>
                                <td className="c-open">
                                    <Link
                                        href={href}
                                        className="icon-btn xs focus-visible:focus-ring"
                                        aria-label={`Open ${volume.appName} storage`}
                                    >
                                        <IconArrowRight aria-hidden="true" />
                                    </Link>
                                </td>
                            </tr>
                        );
                    })}
                    <TableMore limit={limit} noun="Volumes" columns={6} />
                </tbody>
            </table>
        </div>
    );
});
