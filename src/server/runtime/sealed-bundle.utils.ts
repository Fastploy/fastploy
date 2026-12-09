import type { SealedBundle } from "@/shared/agent-protocol/v1/artifacts";
import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import { registryHostForImage } from "@/shared/utils/registry-host.utils";
import type { EnvVariables } from "../utils/env-var.utils";

/** A file mount's permission bits: its owner writes it, every user of the container reads it. */
const FILE_MOUNT_MODE = 0o644;

type SealedBundleSource = Pick<
    AppExecutionModel,
    "appFileMounts" | "sourceType" | "containerImageSource" | "containerRegistryUsername" | "containerRegistryPassword"
>;

function registryCredential(app: SealedBundleSource): SealedBundle["registry"] {
    const { sourceType, containerImageSource, containerRegistryUsername, containerRegistryPassword } = app;
    if (sourceType !== "CONTAINER" || !containerImageSource || !containerRegistryUsername || !containerRegistryPassword)
        return null;
    return {
        host: registryHostForImage(containerImageSource),
        username: containerRegistryUsername,
        password: containerRegistryPassword,
    };
}

/** `computeRegistry` is the Compute registry's pull credential, for a Deployment that runs a build. */
export function deploymentSealedBundle(
    app: SealedBundleSource,
    variables: EnvVariables,
    computeRegistry?: SealedBundle["registry"],
): SealedBundle {
    return {
        variables: Object.entries(variables).map(([name, value]) => ({ name, value })),
        files: app.appFileMounts.map(({ containerMountPath, content }) => ({
            path: containerMountPath,
            mode: FILE_MOUNT_MODE,
            content: Buffer.from(content).toString("base64"),
        })),
        registry: computeRegistry ?? registryCredential(app),
    };
}
