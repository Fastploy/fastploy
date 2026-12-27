import type { AppVolume } from "@prisma/client";
import { DEFAULT_LARGEST_VOLUME_MB } from "@/shared/model/volume-edit.model";
import { DEFAULT_VOLUME_MB, getStorageDefaults, unusedMountPath } from "./storage-defaults.utils";

const at = (...paths: string[]) => paths.map((containerMountPath) => ({ containerMountPath }));

it("mounts a new Volume at the first path the App does not use yet", () => {
    expect(unusedMountPath("/data", [])).toBe("/data");
    expect(unusedMountPath("/data", at("/data", "/data-2", "/uploads"))).toBe("/data-3");
});

it("gives a new Volume real values to save, and an existing one its own", () => {
    expect(DEFAULT_VOLUME_MB).toBe(2_048);
    expect(getStorageDefaults(undefined, 2, at("/data"))).toEqual({
        containerMountPath: "/data-2",
        size: DEFAULT_VOLUME_MB,
        maxSize: DEFAULT_LARGEST_VOLUME_MB,
        sharedAccess: true,
        shareWithOtherApps: false,
        readOnly: false,
        sharedVolumeId: undefined,
    });
    const volume = {
        containerMountPath: "/uploads",
        size: 512,
        sharedAccess: false,
        shareWithOtherApps: true,
        readOnly: true,
        sharedVolumeId: null,
    } as AppVolume;
    expect(getStorageDefaults(volume, 3, at("/uploads"))).toMatchObject({
        containerMountPath: "/uploads",
        size: 512,
        sharedAccess: false,
        shareWithOtherApps: true,
        readOnly: true,
    });
});
