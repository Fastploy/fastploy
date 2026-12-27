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

/** Another engine writes to each of its Volumes as it starts, and an update could not put one it did not copy back. */
export function assertCopiesAll(data: VolumeChoice, volumes: VolumeChoice[]) {
    const other = volumes.find(({ id, sharedVolumeId }) => id !== data.id && !sharedVolumeId);
    if (other)
        throw new ServiceException(
            `An update copies the Volume at ${data.containerMountPath} alone, and the database also has one at ${other.containerMountPath}. Remove that Volume first, or move the data to a new database on the newer version.`,
        );
}

/** Another engine takes the data over as it starts, so it must be started, on the image that holds the data. */
export function startBlockedWords(
    app: { appType: string; desiredState: string; replicas: number; containerImageSource: string | null },
    runningImage: string | null,
) {
    if (app.appType === "POSTGRES") return null;
    if (app.containerImageSource !== runningImage)
        return "The database's image was changed and not deployed. Deploy or discard it first.";
    return app.desiredState === "STOPPED" || app.replicas === 0 ? "Start the database first." : null;
}

export const noRoomToUpgradeWords = (
    server: string,
    { roomBytes, neededBytes }: Record<"roomBytes" | "neededBytes", number>,
) =>
    `${server} has room for ${formatBytes(roomBytes)} more of Volumes, and the upgrade runs on a copy of the database's, which needs ${formatBytes(neededBytes)}. Delete Volumes on that Server, then try again.`;

export const noSpaceToUpgradeWords = (
    server: string,
    { roomBytes, neededBytes }: Record<"roomBytes" | "neededBytes", number>,
) =>
    `${server} has ${formatBytes(roomBytes)} of Volume space free, and the upgrade may write the database's data once more, which takes ${formatBytes(neededBytes)}. Delete Volumes or restore points on that Server, then try again.`;

/** Why the Deployment that starts the other version did not run it, by its first line: the rest is raw output. */
export function startFailureReason(deployment: { status: string; errorMessage: string | null }) {
    const [said] = (deployment.errorMessage ?? "").split("\n");
    if (said) return said;
    return deployment.status === "CANCELLED"
        ? "Its Deployment was cancelled."
        : "Its Deployment ended without a reason.";
}
