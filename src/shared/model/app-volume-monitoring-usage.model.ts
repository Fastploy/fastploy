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
    isBaseVolume: boolean;
}
