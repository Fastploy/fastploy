export interface AppVolumeMonitoringUsageModel {
    computeId: string;
    computeName: string;
    projectId: string;
    projectName: string;
    environmentId: string;
    environmentName: string;
    appName: string;
    appId: string;
    volumeId: string;
    mountPath: string;
    usedBytes: number;
    capacityBytes: number;
    /** What it may grow to by itself. */
    maxBytes: number;
    isBaseVolume: boolean;
}
