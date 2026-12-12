import type { App } from "@prisma/client";
import * as z from "zod";
import { isBuildArgsJson, isDockerStage, isRepositoryPath } from "@/shared/model/app-build-config.model";
import { AUTOSCALE_NEEDS_CPU } from "@/shared/model/app-resource-limits.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { isCommandLine } from "@/shared/utils/command-words.utils";
import { SizeConverter } from "@/shared/utils/size-converter.utils";

/** Every writer must keep these consistent: the dashboard, the REST API, a Stack or fastploy.yaml. */
export type AppSettings = Partial<
    Pick<
        App,
        | "appType"
        | "sourceType"
        | "buildMethod"
        | "replicas"
        | "autoscalingEnabled"
        | "autoscalingMinReplicas"
        | "autoscalingMaxReplicas"
        | "cpuReservation"
        | "containerArgs"
        | "containerCommand"
        | "dockerfilePath"
        | "rootDirectory"
        | "dockerBuildContext"
        | "dockerBuildTarget"
        | "watchPaths"
    >
> & {
    /** Only when this write changes them: stored ones are encrypted. */
    dockerBuildArgs?: string | null;
    appVolumes?: { sharedAccess: boolean }[];
};

const MAX_WATCH_PATHS = 50;
const stringArray = z.array(z.string());

export function maximumReplicas(app: AppSettings) {
    return app.autoscalingEnabled ? (app.autoscalingMaxReplicas ?? 3) : (app.replicas ?? 1);
}

function isStringArrayJson(value: string) {
    try {
        return stringArray.safeParse(JSON.parse(value)).success;
    } catch {
        return false;
    }
}

const isDatabase = (app: AppSettings) => (app.appType ?? "APP") !== "APP";
const isGitSource = (app: AppSettings) => (app.sourceType ?? "GIT") !== "CONTAINER";
const outside = (path?: string | null) => !!path && !isRepositoryPath(path);

const rules: ((app: AppSettings) => string | false | undefined)[] = [
    (app) =>
        app.autoscalingEnabled &&
        ((app.autoscalingMinReplicas ?? 1) < 1 || maximumReplicas(app) < (app.autoscalingMinReplicas ?? 1)) &&
        "Maximum Replicas must be greater than or equal to Minimum Replicas.",
    (app) => app.autoscalingEnabled && !app.cpuReservation && AUTOSCALE_NEEDS_CPU,
    (app) =>
        isDatabase(app) &&
        (app.autoscalingEnabled || maximumReplicas(app) > 1) &&
        "Database Apps support one replica. Database replication is not configured by App autoscaling.",
    (app) =>
        maximumReplicas(app) > 1 &&
        app.appVolumes?.some((volume) => !volume.sharedAccess) &&
        "Several replicas need every Volume to be shared. Share the Volumes or run one replica.",
    (app) =>
        !!app.containerCommand &&
        !isCommandLine(app.containerCommand) &&
        "Close every quote in the command, and escape a final backslash.",
    (app) =>
        !!app.containerArgs &&
        !isStringArrayJson(app.containerArgs) &&
        'Container arguments must be a valid JSON array, e.g., ["arg1", "arg2"]',
    (app) => isDatabase(app) && isGitSource(app) && "Only application workloads can use Git sources.",
    (app) =>
        isGitSource(app) &&
        app.buildMethod === "DOCKERFILE" &&
        !app.dockerfilePath &&
        "Enter the Dockerfile's path in the repository.",
    (app) => outside(app.dockerfilePath) && "Dockerfile path must be a file inside the repository.",
    (app) => outside(app.rootDirectory) && "Root directory must be a folder inside the repository.",
    (app) => outside(app.dockerBuildContext) && "Build context must be a relative path within the repository.",
    (app) => !isDockerStage(app.dockerBuildTarget ?? "") && "Enter a Dockerfile stage name.",
    (app) =>
        !isBuildArgsJson(app.dockerBuildArgs ?? "") &&
        "Enter a JSON object with valid argument names and string values.",
    (app) =>
        !!app.watchPaths &&
        (app.watchPaths.length > MAX_WATCH_PATHS ||
            app.watchPaths.some((path) => path.length > 256 || !isRepositoryPath(path))) &&
        "Paths are relative to the repository root, like apps/web/**.",
];

type VolumeSettings = { size?: number; sharedAccess?: boolean; shareWithOtherApps?: boolean };

const MIB = 1024 * 1024;

type StoredVolume = Required<Pick<VolumeSettings, "size" | "sharedAccess">> & { imageSize?: number | null };

/**
 * An existing Volume never gets smaller than the image its Server made, and keeps whether all replicas share it. The
 * image is the floor, not the saved size, so a growth the Server refused can be set back to a size that fits.
 */
export function assertVolumeSettings(
    volume: VolumeSettings,
    previous: StoredVolume | undefined,
    app: AppSettings,
): boolean {
    const floor = previous && (previous.imageSize ?? previous.size);
    if (floor !== undefined && volume.size !== undefined && volume.size < floor)
        throw new ServiceException(
            `A Volume can't shrink, and this one has ${SizeConverter.convertBytesToReadableSize(floor * MIB)} on its Server. Choose that size or more.`,
        );
    const sharedAccess = previous?.sharedAccess ?? volume.sharedAccess ?? false;
    if (maximumReplicas(app) > 1 && !sharedAccess)
        throw new ServiceException(
            "This App runs several Replicas, so all of them must mount its Volume. Set Mounted by to All replicas.",
        );
    if (volume.shareWithOtherApps && !sharedAccess)
        throw new ServiceException(
            "Other Apps can attach only a Volume all Replicas mount. Set Mounted by to All replicas.",
        );
    return sharedAccess;
}

/** With the message the dashboard shows for the same problem. */
export function assertAppSettings(app: AppSettings) {
    for (const rule of rules) {
        const problem = rule(app);
        if (problem) throw new ServiceException(problem);
    }
}
