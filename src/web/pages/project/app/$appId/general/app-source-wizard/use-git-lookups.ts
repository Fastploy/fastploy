import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type {
    AppBuildMethod,
    AppDockerfileDetectionModel,
    AppSourceInfoInputModel,
} from "@/shared/model/app-source-info.model";
import { isGitSource } from "@/shared/utils/git-source.utils";
import { useApiContext } from "@/web/lib/api/api-provider";
import { useAsyncOptions } from "@/web/lib/hooks/use-async-options";
import { Actions } from "@/web/lib/utils/actions.utils";
import { asActionResult } from "../../use-app-setting-save";
import { getGitLookupInput } from "./app-source-wizard.utils";
import { defaultDockerfilePath, type SourceFormPatch } from "./types";

/** The repository lookups of the source wizard: its branches, and the Dockerfile a Dockerfile build uses. */
export function useGitLookups({
    appId,
    formData,
    updateFormData,
}: {
    appId: string;
    formData: AppSourceInfoInputModel;
    updateFormData: (patch: SourceFormPatch) => void;
}) {
    const { client } = useApiContext();
    const branchOptions = useAsyncOptions<string>("Branches could not be loaded.");
    const [isDetectingDockerfile, setIsDetectingDockerfile] = useState(false);
    /** The branch it last looked on had no Dockerfile. */
    const [dockerfileMissing, setDockerfileMissing] = useState(false);

    const loadBranches = async () => {
        if (formData.sourceType !== "GITHUB" && !formData.gitUrl?.trim()) {
            branchOptions.setState((current) => ({
                ...current,
                status: "error",
                error: "Enter a Git repository URL first.",
            }));
            return false;
        }
        const inputData = getGitLookupInput(formData);
        const result = await branchOptions.load(() =>
            Actions.run(() =>
                asActionResult(() =>
                    client.call(appContracts.listAppGitBranches, { params: { appId }, body: inputData }),
                ),
            ),
        );
        if (result === undefined) return false;
        if (formData.gitBranch && !result.includes(formData.gitBranch)) updateFormData({ gitBranch: "" });
        return true;
    };

    const detectDockerfile = async () => {
        if (!isGitSource(formData.sourceType) || !formData.gitUrl || !formData.gitBranch) return;
        const inputData: AppDockerfileDetectionModel = {
            ...getGitLookupInput(formData),
            gitUrl: formData.gitUrl,
            gitBranch: formData.gitBranch,
        };
        setIsDetectingDockerfile(true);
        try {
            const { dockerfilePath } = await Actions.run(() =>
                asActionResult(() =>
                    client.call(appContracts.detectAppDockerfile, { params: { appId }, body: inputData }),
                ),
            );
            setDockerfileMissing(!dockerfilePath);
            updateFormData({ dockerfilePath: dockerfilePath || defaultDockerfilePath });
        } finally {
            setIsDetectingDockerfile(false);
        }
    };

    /** Switching to a Dockerfile build looks for the repository's Dockerfile. */
    const selectBuildMethod = async (buildMethod: AppBuildMethod) => {
        const detect = buildMethod === "DOCKERFILE" && formData.buildMethod !== "DOCKERFILE";
        updateFormData({ buildMethod });
        if (detect) await detectDockerfile();
    };

    return { branchOptions, loadBranches, isDetectingDockerfile, dockerfileMissing, selectBuildMethod };
}
