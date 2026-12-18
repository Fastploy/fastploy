export interface AppMonitoringUsageModel {
    computeId: string;
    computeName: string;
    projectId: string;
    projectName: string;
    environmentId: string;
    environmentName: string;
    appName: string;
    appId: string;
    /** False while the live sample has no figures for the App, as for one just started; its usage reads 0 then. */
    measured: boolean;
    cpuUsage: number;
    cpuUsagePercent: number;
    ramUsageBytes: number;
    currentReplicas: number;
    replicas: number;
    autoscalingEnabled: boolean;
    autoscalingMinReplicas: number;
    autoscalingMaxReplicas: number;
}
