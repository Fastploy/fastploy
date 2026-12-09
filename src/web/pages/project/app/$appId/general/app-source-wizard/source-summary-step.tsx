import {
    type AppBuildMethod,
    type AppSourceInfoInputModel,
    buildMethodLabels,
} from "@/shared/model/app-source-info.model";
import { registryChoice } from "./app-source-wizard.utils";
import { SecretSummaryRow, SummaryRow } from "./source-wizard-fields";
import { defaultDockerfilePath, type SourceType, sourceTypeLabels } from "./types";

export function SourceSummaryStep({
    formData,
    variableCount,
    publicKey,
    showGitToken,
    setShowGitToken,
    showRegistryPassword,
    setShowRegistryPassword,
}: {
    formData: AppSourceInfoInputModel;
    /** Shown when the wizard asked for variables. */
    variableCount?: number;
    publicKey?: string;
    showGitToken: boolean;
    setShowGitToken: (show: boolean) => void;
    showRegistryPassword: boolean;
    setShowRegistryPassword: (show: boolean) => void;
}) {
    return (
        <div className="space-y-4 rounded-md border p-4">
            <SummaryRow label="Source type" value={sourceTypeLabels[formData.sourceType as SourceType]} />
            {formData.sourceType === "CONTAINER" ? (
                <ContainerSummary
                    formData={formData}
                    showPassword={showRegistryPassword}
                    setShowPassword={setShowRegistryPassword}
                />
            ) : (
                <GitSummary
                    formData={formData}
                    publicKey={publicKey}
                    showToken={showGitToken}
                    setShowToken={setShowGitToken}
                />
            )}
            {variableCount !== undefined && (
                <SummaryRow
                    label="Variables"
                    value={
                        variableCount === 0
                            ? "None"
                            : `${variableCount} ${variableCount === 1 ? "variable" : "variables"}`
                    }
                />
            )}
        </div>
    );
}

function GitSummary({
    formData,
    publicKey,
    showToken,
    setShowToken,
}: {
    formData: AppSourceInfoInputModel;
    publicKey?: string;
    showToken: boolean;
    setShowToken: (show: boolean) => void;
}) {
    return (
        <>
            <SummaryRow label="Git URL" value={formData.gitUrl ?? ""} mono />
            <SummaryRow label="Git branch" value={formData.gitBranch ?? ""} />
            <SummaryRow
                label="Build method"
                value={buildMethodLabels[(formData.buildMethod as AppBuildMethod | undefined) ?? "AUTOMATIC"]}
            />
            {formData.buildMethod === "DOCKERFILE" ? (
                <SummaryRow label="Dockerfile path" value={formData.dockerfilePath ?? defaultDockerfilePath} mono />
            ) : (
                <SummaryRow label="Root directory" value={formData.rootDirectory?.trim() || "Repository root"} mono />
            )}
            <GitAccessSummary
                formData={formData}
                publicKey={publicKey}
                showToken={showToken}
                setShowToken={setShowToken}
            />
        </>
    );
}

/** How Fastploy reaches the repository: credentials, the GitHub App's repository, or a deploy key. */
function GitAccessSummary({
    formData,
    publicKey,
    showToken,
    setShowToken,
}: {
    formData: AppSourceInfoInputModel;
    publicKey?: string;
    showToken: boolean;
    setShowToken: (show: boolean) => void;
}) {
    if (formData.sourceType === "GIT") {
        return <GitCredentialsSummary formData={formData} showToken={showToken} setShowToken={setShowToken} />;
    }
    if (formData.sourceType === "GITHUB") {
        return (
            <SummaryRow
                label="GitHub repository"
                value={`${formData.githubRepositoryOwner}/${formData.githubRepositoryName}`}
            />
        );
    }
    return <SummaryRow label="Deploy key" value={publicKey ? "Deploy key generated" : "Not generated"} />;
}

function GitCredentialsSummary({
    formData,
    showToken,
    setShowToken,
}: {
    formData: AppSourceInfoInputModel;
    showToken: boolean;
    setShowToken: (show: boolean) => void;
}) {
    return (
        <>
            <SummaryRow
                label="Git credentials"
                value={formData.gitConnectionId ? "Git Connection selected" : formData.gitUsername || "Not configured"}
            />
            {!formData.gitConnectionId && (
                <SecretSummaryRow
                    label="Git password or token"
                    value={formData.gitToken ?? ""}
                    visible={showToken}
                    onVisibleChange={setShowToken}
                />
            )}
        </>
    );
}

function ContainerSummary({
    formData,
    showPassword,
    setShowPassword,
}: {
    formData: AppSourceInfoInputModel;
    showPassword: boolean;
    setShowPassword: (show: boolean) => void;
}) {
    return (
        <>
            <SummaryRow label="Image name" value={formData.containerImageSource ?? ""} mono />
            <SummaryRow
                label="Pulled with"
                value={
                    {
                        auto: "The best matching Container Registry",
                        manual: `Username ${formData.containerRegistryUsername || "not set"}`,
                    }[registryChoice(formData)] ?? "The chosen Container Registry"
                }
            />
            {registryChoice(formData) === "manual" && (
                <SecretSummaryRow
                    label="Registry password"
                    value={formData.containerRegistryPassword ?? ""}
                    visible={showPassword}
                    onVisibleChange={setShowPassword}
                />
            )}
        </>
    );
}
