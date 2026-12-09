export interface AppMonitoringUsageModel {
    computeId: string;
    computeName: string;
    projectId: string;
    projectName: string;
    environmentId: string;
    environmentName: string;
    appName: string;
    appId: string;
    cpuUsage: number;
    cpuUsagePercent: number;
    ramUsageBytes: number;
    currentReplicas: number;
    replicas: number;
    autoscalingEnabled: boolean;
    autoscalingMinReplicas: number;
    autoscalingMaxReplicas: number;
}
