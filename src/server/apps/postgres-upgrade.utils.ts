import { ServiceException } from "@/shared/model/service.exception.model";
import { SizeConverter } from "@/shared/utils/size-converter.utils";

export const DEFAULT_PGDATA = "/var/lib/fp-postgres/data";

export const upgradeTaskSource = (upgradeId: string) => `postgres-upgrade-${upgradeId}`;
export const isUpgradeTask = (source: string) => source.startsWith("postgres-upgrade-");

type VolumeChoice = { id: string; containerMountPath: string; sharedVolumeId?: string | null };

const within = (path: string, directory: string) =>
    path === directory || path.startsWith(directory.endsWith("/") ? directory : `${directory}/`);

/** An upgrade copies and swaps that Volume alone, so the data must be on it. */
export function dataVolumeOf<T extends VolumeChoice>(pgdata: string, volumes: T[]): T {
    const holding = volumes
        .filter((volume) => within(pgdata, volume.containerMountPath))
        .sort((a, b) => b.containerMountPath.length - a.containerMountPath.length);
    const [volume] = holding;
    if (!volume)
        throw new ServiceException(
            `The database keeps its data in ${pgdata}, which is on none of its Volumes, so it can't be upgraded in place.`,
        );
    if (volume.sharedVolumeId)
        throw new ServiceException("The database's data is on another App's Volume, so it can't be upgraded in place.");
    return volume;
}

const readable = (bytes: number) => SizeConverter.convertBytesToReadableSize(bytes);

export const noRoomToUpgradeWords = (
    server: string,
    { roomBytes, neededBytes }: Record<"roomBytes" | "neededBytes", number>,
) =>
    `${server} has room for ${readable(roomBytes)} more of Volumes, and the upgrade runs on a copy of the database's, which needs ${readable(neededBytes)}. Delete Volumes on that Server, then try again.`;

const FAILURE_LINE = /^(fastploy-upgrade-postgres: |FATAL|ERROR|fatal|Your installation|There seems to be|could not )/;

/** pg_upgrade wraps a sentence over lines, each next line starting in lower case. */
function failureReasons(output: string): string[] {
    const reasons: string[] = [];
    let open = false;
    for (const line of output.split("\n").map((text) => text.trim())) {
        if (FAILURE_LINE.test(line)) {
            reasons.push(line.replace(/^fastploy-upgrade-postgres: /, ""));
            open = !line.endsWith(".");
        } else if (open && /^[a-z]/.test(line)) {
            reasons[reasons.length - 1] += ` ${line}`;
            open = !line.includes(".");
        } else open = false;
    }
    return reasons.map((reason) => reason.replace(/^(.*?)\.(\s.*)?$/, "$1"));
}

export function upgradeFailureReason(task: { error: string | null; output: string | null; lost: boolean }): string {
    if (task.lost) return "The Server restarted or lost the upgrade while it ran.";
    const said = failureReasons(task.output ?? "").slice(-2);
    if (said.length > 0) return said.join(". ");
    return task.error ?? "The upgrade stopped without saying why.";
}
