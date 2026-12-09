import os from "node:os";
import path from "node:path";

export const PathUtils = {
    isProduction: process.env.NODE_ENV === "production",
    isTest: process.env.VITEST === "true",
    get localRoot() {
        return PathUtils.isTest
            ? path.join(os.tmpdir(), "fastploy-tests", String(process.pid), "storage")
            : path.resolve(process.env.FP_STORAGE_ROOT || "storage");
    },
    get internalDataRoot() {
        return PathUtils.isProduction && !process.env.FP_STORAGE_ROOT
            ? "/app/storage"
            : path.join(PathUtils.localRoot, "internal");
    },
    get tempDataRoot() {
        return PathUtils.isProduction && !process.env.FP_STORAGE_ROOT
            ? "/app/tmp-storage"
            : path.join(PathUtils.localRoot, "tmp");
    },
    get tempGitSshPath() {
        return path.join(PathUtils.tempDataRoot, "git-ssh");
    },
    get gitRootPath() {
        return path.join(PathUtils.tempDataRoot, "git");
    },
    get tempVolumeDownloadPath() {
        return path.join(PathUtils.tempDataRoot, "volume-downloads");
    },
    get persistedLogsPath() {
        return path.join(PathUtils.internalDataRoot, "app-logs");
    },
    appLogsFolder(appId: string): string {
        return path.join(PathUtils.persistedLogsPath, `${appId}`);
    },
    appLogsFile(appId: string, date: Date): string {
        const dateString = date.toISOString().split("T")[0];
        return path.join(PathUtils.appLogsFolder(appId), `${appId}_${dateString}.tar.gz`);
    },
    gitRootPathForApp(appId: string): string {
        return path.join(PathUtils.gitRootPath, PathUtils.convertIdToFolderFriendlyName(appId));
    },
    get deploymentLogsPath() {
        return path.join(PathUtils.internalDataRoot, "deployment-logs");
    },
    appDeploymentLogFile(deploymentId: string): string {
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(deploymentId)) throw new Error("Invalid deployment ID.");
        return path.join(PathUtils.deploymentLogsPath, `${deploymentId}.log`);
    },
    appDeploymentLogOwnerFile(deploymentId: string): string {
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(deploymentId)) throw new Error("Invalid deployment ID.");
        return path.join(PathUtils.deploymentLogsPath, `${deploymentId}.owner`);
    },
    volumeDownloadFolder(volumeId: string): string {
        return path.join(PathUtils.tempVolumeDownloadPath, `${volumeId}-data`);
    },
    volumeDownloadZipPath(volumeId: string): string {
        return path.join(PathUtils.tempVolumeDownloadPath, `${volumeId}.tar.gz`);
    },
    splitPath(relativePath: string): {
        folderPath: string | undefined;
        filePath: string;
    } {
        const folderPath = path.posix.dirname(relativePath);
        return {
            folderPath: folderPath === "." ? undefined : folderPath,
            filePath: path.posix.basename(relativePath),
        };
    },
    convertIdToFolderFriendlyName(id: string): string {
        return id.replace(/[^a-zA-Z0-9]/g, "_");
    },
};
