import { posix } from "node:path";
import { PathUtils } from "@/server/utils/path.utils";
import { ServiceException } from "@/shared/model/service.exception.model";

/**
 * Includes the wait in the Compute's build queue. The longest the Agent takes (agent/internal/runtime/builds.go): an
 * image of gigabytes needs hours to reach its registry from a Server on a slow link.
 */
export const BUILD_TIMEOUT_MINUTES = 240;
/** The most one clone takes on the control plane, which reads only a commit's paths and small files. */
export const GIT_CLONE_LIMIT_MIB = 1024;
/** A fresh container per build. */
export const BUILDKIT_IMAGE =
    "docker.io/moby/buildkit:v0.34.1-rootless@sha256:f68752a5a94acfcdad2d07867b7075601a421638e17fc5f28efc1c814d0c4f89";
/** In a container of its own that holds the Git credential. */
export const BUILD_GIT_IMAGE =
    "docker.io/alpine/git:latest@sha256:ce84fd6a057b4dc5cf5009da2dd832f1c6d096c1984bf50496cf3c256402264d";
/** Where the Agent mounts a build's workspace: the clone in `source`, BuildKit's metadata file beside it. */
export const BUILD_WORKSPACE_MOUNT_PATH = "/workspace";
export const BUILD_SOURCE_PATH = `${BUILD_WORKSPACE_MOUNT_PATH}/source`;
export const BUILD_METADATA_FILE = `${BUILD_WORKSPACE_MOUNT_PATH}/metadata.json`;
export const RAILPACK_PLAN_PATH = `${BUILD_WORKSPACE_MOUNT_PATH}/plan`;
/** On tmpfs, outside the workspace BuildKit reads from. */
export const BUILD_VARIABLES_MOUNT_PATH = "/build-variables";

/** Anything that escapes the repository is refused. */
function repositoryFolder(folderPath: string | null | undefined) {
    if (!folderPath) return ".";
    const normalized = posix.normalize(folderPath);
    if (
        posix.isAbsolute(normalized) ||
        normalized === ".." ||
        normalized.startsWith("../") ||
        normalized.includes("\0")
    ) {
        throw new ServiceException("Build paths must stay within the repository.");
    }
    return normalized.replace(/\/$/, "");
}

export function buildSourceSubPath(folderPath: string | null | undefined) {
    const folder = repositoryFolder(folderPath);
    return folder === "." ? BUILD_SOURCE_PATH : `${BUILD_SOURCE_PATH}/${folder}`;
}

type BuildPaths = {
    buildMethod: string;
    rootDirectory?: string | null;
    dockerfilePath?: string | null;
    dockerBuildContext?: string | null;
};

export function dockerfileFolders(app: Pick<BuildPaths, "dockerfilePath" | "dockerBuildContext">) {
    const { folderPath, filePath } = PathUtils.splitPath(app.dockerfilePath || "./Dockerfile");
    const dockerfile = repositoryFolder(folderPath);
    const context = app.dockerBuildContext == null ? dockerfile : repositoryFolder(app.dockerBuildContext);
    return { context, dockerfile, filename: filePath };
}

/** Equal folders at two commits build the same image. */
export function buildInputFolders(app: BuildPaths) {
    if (app.buildMethod !== "DOCKERFILE") return [repositoryFolder(app.rootDirectory)];
    const { context, dockerfile } = dockerfileFolders(app);
    return [...new Set([context, dockerfile])];
}
