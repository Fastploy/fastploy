import type { AppVolume } from "@prisma/client";
import type { z } from "zod";
import { type appVolumeEditZodModel, DEFAULT_LARGEST_VOLUME_MB } from "@/shared/model/volume-edit.model";

/** A new Volume's size, in MB: small, since it grows by itself but never shrinks. */
export const DEFAULT_VOLUME_MB = 2 * 1024;

/** The mount path a new Volume gets: `preferred`, or `preferred-2`, `-3`... while the App already mounts one there. */
export function unusedMountPath(preferred: string, volumes: Pick<AppVolume, "containerMountPath">[]): string {
    const taken = new Set(volumes.map(({ containerMountPath }) => containerMountPath));
    if (!taken.has(preferred)) return preferred;
    let suffix = 2;
    while (taken.has(`${preferred}-${suffix}`)) suffix++;
    return `${preferred}-${suffix}`;
}

/** A Volume's own values, or for a new one the values it saves with unless the person changes them. */
export function getStorageDefaults(
    volume: AppVolume | undefined,
    replicas: number,
    volumes: Pick<AppVolume, "containerMountPath">[],
): z.input<typeof appVolumeEditZodModel> {
    return {
        containerMountPath: volume?.containerMountPath ?? unusedMountPath("/data", volumes),
        size: volume?.size ?? DEFAULT_VOLUME_MB,
        maxSize: Math.max(volume?.maxSize ?? DEFAULT_LARGEST_VOLUME_MB, volume?.size ?? 0),
        sharedAccess: volume?.sharedAccess ?? replicas > 1,
        shareWithOtherApps: volume?.shareWithOtherApps ?? false,
        readOnly: volume?.readOnly ?? false,
        sharedVolumeId: volume?.sharedVolumeId ?? undefined,
    };
}
