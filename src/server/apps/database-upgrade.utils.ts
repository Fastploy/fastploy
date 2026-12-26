import { formatBytes } from "@/shared/format/number";
import { ServiceException } from "@/shared/model/service.exception.model";

type VolumeChoice = { id: string; containerMountPath: string; sharedVolumeId?: string | null };

const within = (path: string, directory: string) =>
    path === directory || path.startsWith(directory.endsWith("/") ? directory : `${directory}/`);

/** An upgrade copies and swaps that Volume alone, so the data must be on it. */
export function dataVolumeOf<T extends VolumeChoice>(dataPath: string, volumes: T[]): T {
    const holding = volumes
        .filter((volume) => within(dataPath, volume.containerMountPath))
        .sort((a, b) => b.containerMountPath.length - a.containerMountPath.length);
    const [volume] = holding;
    if (!volume)
        throw new ServiceException(
            `The database keeps its data in ${dataPath}, which is on none of its Volumes, so it can't be upgraded in place.`,
        );
    if (volume.sharedVolumeId)
        throw new ServiceException("The database's data is on another App's Volume, so it can't be upgraded in place.");
    return volume;
}

export const noRoomToUpgradeWords = (
    server: string,
    { roomBytes, neededBytes }: Record<"roomBytes" | "neededBytes", number>,
) =>
    `${server} has room for ${formatBytes(roomBytes)} more of Volumes, and the upgrade runs on a copy of the database's, which needs ${formatBytes(neededBytes)}. Delete Volumes on that Server, then try again.`;

/** Why the Deployment that starts the other version did not run it, by its first line: the rest is raw output. */
export function startFailureReason(deployment: { status: string; errorMessage: string | null }) {
    const [said] = (deployment.errorMessage ?? "").split("\n");
    if (said) return said;
    return deployment.status === "CANCELLED"
        ? "Its Deployment was cancelled."
        : "Its Deployment ended without a reason.";
}
