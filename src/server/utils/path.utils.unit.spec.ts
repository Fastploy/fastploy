import path from "node:path";
import { PathUtils } from "@/server/utils/path.utils";

const developmentInternalRoot = path.join(process.cwd(), "storage", "internal");
const developmentTempRoot = path.join(process.cwd(), "storage", "tmp");

describe("PathUtils", () => {
    beforeEach(() => {
        vi.resetModules();
        PathUtils.isTest = false;
        vi.stubEnv("FP_STORAGE_ROOT", "");
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        PathUtils.isProduction = false;
        PathUtils.isTest = false;
    });

    describe("localRoot", () => {
        it("uses host storage in production when a local root is configured", () => {
            PathUtils.isProduction = true;
            vi.stubEnv("FP_STORAGE_ROOT", "./storage");
            expect(PathUtils.internalDataRoot).toBe(developmentInternalRoot);
            expect(PathUtils.tempDataRoot).toBe(developmentTempRoot);
        });

        it("resolves an explicitly configured storage directory", () => {
            PathUtils.isProduction = true;
            vi.stubEnv("FP_STORAGE_ROOT", "./custom-storage");
            expect(PathUtils.internalDataRoot).toBe(path.resolve("custom-storage", "internal"));
            expect(PathUtils.tempDataRoot).toBe(path.resolve("custom-storage", "tmp"));
        });

        it("isolates Vitest files from development storage", () => {
            PathUtils.isTest = true;

            expect(PathUtils.localRoot).not.toBe(path.join(process.cwd(), "storage"));
            expect(PathUtils.localRoot).toContain(path.join("fastploy-tests", String(process.pid), "storage"));
        });
    });

    describe("internalDataRoot", () => {
        it("should return production path when NODE_ENV is production", () => {
            PathUtils.isProduction = true;
            expect(PathUtils.internalDataRoot).toBe("/app/storage");
        });

        it("should return development path when NODE_ENV is not production", () => {
            expect(PathUtils.internalDataRoot).toBe(developmentInternalRoot);
        });
    });

    describe("tempDataRoot", () => {
        it("should return production path when NODE_ENV is production", () => {
            PathUtils.isProduction = true;
            expect(PathUtils.tempDataRoot).toBe("/app/tmp-storage");
        });

        it("should return development path when NODE_ENV is not production", () => {
            expect(PathUtils.tempDataRoot).toBe(developmentTempRoot);
        });
    });

    describe("gitRootPath", () => {
        it("should return the correct git root path", () => {
            expect(PathUtils.gitRootPath).toBe(path.join(developmentTempRoot, "git"));
        });
    });

    describe("tempVolumeDownloadPath", () => {
        it("should return the correct temp volume download path", () => {
            expect(PathUtils.tempVolumeDownloadPath).toBe(path.join(developmentTempRoot, "volume-downloads"));
        });
    });

    describe("gitRootPathForApp", () => {
        it("should return the correct git root path for app", () => {
            const appId = "testApp";
            expect(PathUtils.gitRootPathForApp(appId)).toBe(path.join(developmentTempRoot, "git", "testApp"));
        });
    });

    describe("deploymentLogsPath", () => {
        it("should return the correct deployment logs path", () => {
            expect(PathUtils.deploymentLogsPath).toBe(path.join(developmentInternalRoot, "deployment-logs"));
        });
    });

    describe("appDeploymentLogFile", () => {
        it("should return the correct app deployment log file path", () => {
            const deploymentId = "deploy123";
            expect(PathUtils.appDeploymentLogFile(deploymentId)).toBe(
                path.join(developmentInternalRoot, "deployment-logs", "deploy123.log"),
            );
        });
    });

    describe("volumeDownloadFolder", () => {
        it("should return the correct volume download folder path", () => {
            const volumeId = "volume123";
            expect(PathUtils.volumeDownloadFolder(volumeId)).toBe(
                path.join(developmentTempRoot, "volume-downloads", "volume123-data"),
            );
        });
    });

    describe("volumeDownloadZipPath", () => {
        it("should return the correct volume download zip path", () => {
            const volumeId = "volume123";
            expect(PathUtils.volumeDownloadZipPath(volumeId)).toBe(
                path.join(developmentTempRoot, "volume-downloads", "volume123.tar.gz"),
            );
        });
    });

    describe("convertIdToFolderFriendlyName", () => {
        it("should convert id to folder friendly name", () => {
            const id = "test@123!";
            expect(PathUtils.convertIdToFolderFriendlyName(id)).toBe("test_123_");
        });
    });

    describe("splitPath", () => {
        it("should split the path correctly when there is a folder", () => {
            const relativePath = "folder/file.txt";
            const result = PathUtils.splitPath(relativePath);
            expect(result).toEqual({ folderPath: "folder", filePath: "file.txt" });
        });

        it("should split the path correctly when there is a folder 2", () => {
            const relativePath = ".backend/Dockerfile";
            const result = PathUtils.splitPath(relativePath);
            expect(result).toEqual({ folderPath: ".backend", filePath: "Dockerfile" });
        });

        it("should split the path correctly when there is are 2 folders", () => {
            const relativePath = "./cats/backend/Dockerfile";
            const result = PathUtils.splitPath(relativePath);
            expect(result).toEqual({ folderPath: "./cats/backend", filePath: "Dockerfile" });
        });

        it("should split the path correctly when there is no folder", () => {
            const relativePath = "file.txt";
            const result = PathUtils.splitPath(relativePath);
            expect(result).toEqual({ folderPath: undefined, filePath: "file.txt" });
        });

        it("should split the path correctly when there is no folder 2", () => {
            const relativePath = "./file.txt";
            const result = PathUtils.splitPath(relativePath);
            expect(result).toEqual({ folderPath: undefined, filePath: "file.txt" });
        });

        it("should split the path correctly when there are two points in the path", () => {
            const relativePath = "./InnoSwipe.WebApi/Dockerfile";
            const result = PathUtils.splitPath(relativePath);
            expect(result).toEqual({ folderPath: "./InnoSwipe.WebApi", filePath: "Dockerfile" });
        });
    });
});
