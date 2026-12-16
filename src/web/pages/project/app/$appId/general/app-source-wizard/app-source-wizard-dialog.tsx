import type { ContainerRegistryConnection, GitConnection } from "@prisma/client";
import {} from "@tabler/icons-react";
import { type ReactNode, useState } from "react";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { AppBuildMethod, AppSourceInfoInputModel } from "@/shared/model/app-source-info.model";
import type { AppVariablesFormModel } from "@/shared/model/env-edit.model";
import type { GitHubInstallationViewModel, GitHubRepositoryViewModel } from "@/shared/model/github-app.model";
import { SaveDeployActions } from "@/web/components/custom/save-deploy-actions";
import { WizardFooter as SharedWizardFooter } from "@/web/components/custom/wizard";
import { Button } from "@/web/components/ui/button";
import { DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/web/components/ui/dialog";
import { Loader } from "@/web/components/ui/loader";
import { Actions } from "@/web/lib/utils/actions.utils";
import {
    getCredentialFieldsShown,
    getNextStep,
    getStepDescription,
    getStepTitle,
    isNextDisabled,
    needsPassword,
    resetForSourceType,
    toSourceInput,
} from "./app-source-wizard.utils";
import { BuildStep } from "./build-step";
import { ContainerImageStep } from "./container-image-step";
import { GitBranchStep } from "./git-branch-step";
import { GitHttpsUrlStep } from "./git-https-url-step";
import { GitSshUrlStep } from "./git-ssh-url-step";
import { GitHubRepositoryStep } from "./github-repository-step";
import { SourceSummaryStep } from "./source-summary-step";
import { SourceTypeStep } from "./source-type-step";
import { defaultDockerfilePath, type SourceFormPatch, type SourceType, type StepId } from "./types";
import { useGitLookups } from "./use-git-lookups";
import { useGitSshKey } from "./use-git-ssh-key";
import { useGitHubRepositoryOptions } from "./use-github-repository-options";
import { useWizardNavigation } from "./use-wizard-navigation";
import { useWizardSave } from "./use-wizard-save";
import { VariablesStep } from "./variables-step";
import { AppSourceWizardProgress } from "./wizard-progress";

export function AppSourceWizardDialog({
    app,
    gitSshPublicKey,
    registryConnections,
    gitConnections,
    githubInstallations,
    variables,
}: {
    app: AppExtendedModel;
    gitSshPublicKey?: string;
    registryConnections: ContainerRegistryConnection[];
    gitConnections: GitConnection[];
    githubInstallations: GitHubInstallationViewModel[];
    variables?: AppVariablesFormModel;
}) {
    const { step, history, goTo, goBack } = useWizardNavigation();
    const [formData, setFormData] = useState<AppSourceInfoInputModel>(() => toSourceInput(app));
    const updateFormData = (patch: Partial<AppSourceInfoInputModel>) => {
        setFormData((current) => ({ ...current, ...patch }));
    };
    const { branchOptions, loadBranches, isDetectingDockerfile, dockerfileMissing, selectBuildMethod } = useGitLookups({
        appId: app.id,
        formData,
        updateFormData,
    });
    const { publicKey, isEnsuringKey, regenerateKey } = useGitSshKey({
        appId: app.id,
        gitUrl: formData.gitUrl,
        initialKey: gitSshPublicKey,
        active: step === "ssh-url",
    });
    const repositoryOptions = useGitHubRepositoryOptions({
        appId: app.id,
        installationId: formData.githubAppInstallationId,
        active: step === "github-repository",
    });
    const { items: githubRepositories, error: repositoryError } = repositoryOptions.state;
    const { items: branches, error: branchError } = branchOptions.state;
    const isLoadingRepositories = repositoryOptions.state.status === "loading";
    const isLoadingBranches = branchOptions.state.status === "loading";
    const { includeVariables, envVars, setEnvVars, variableCount, pendingSaveAction, save } = useWizardSave(
        app,
        formData,
        variables,
    );
    const [visibleCredentials, setVisibleCredentials] = useState({ gitToken: false, registryPassword: false });
    const { gitToken: showGitToken, registryPassword: showRegistryPassword } = visibleCredentials;
    const setShowGitToken = (gitToken: boolean) => setVisibleCredentials((current) => ({ ...current, gitToken }));
    const setShowRegistryPassword = (registryPassword: boolean) =>
        setVisibleCredentials((current) => ({ ...current, registryPassword }));

    const canUseGitSources = app.appType === "APP";
    const showCredentials = getCredentialFieldsShown(formData);

    const chooseSourceType = (sourceType: SourceType) => {
        branchOptions.setState({ status: "ready", items: [], error: null });
        repositoryOptions.setState({ status: "ready", items: [], error: null });
        setFormData((current) => resetForSourceType(current, sourceType));
    };

    const loadRepositories = repositoryOptions.reload;

    /** Another repository or credential makes the last branch lookup, and its error, stale. */
    const changeRepository = (patch: SourceFormPatch) => {
        branchOptions.setState({ status: "ready", items: [], error: null });
        updateFormData(patch);
    };

    const selectGitHubInstallation = (githubAppInstallationId: string) => {
        branchOptions.setState({ status: "ready", items: [], error: null });
        repositoryOptions.setState({ status: "ready", items: [], error: null });
        updateFormData({
            githubAppInstallationId,
            githubRepositoryId: "",
            githubRepositoryOwner: "",
            githubRepositoryName: "",
            gitUrl: "",
            gitBranch: "",
        });
    };

    const selectGitHubRepository = (repository: GitHubRepositoryViewModel) => {
        updateFormData({
            githubRepositoryId: repository.id,
            githubRepositoryOwner: repository.owner,
            githubRepositoryName: repository.name,
            gitUrl: `https://github.com/${repository.fullName}.git`,
            gitBranch: repository.defaultBranch,
        });
    };

    const selectGitBranch = (gitBranch: string) => {
        updateFormData({ gitBranch });
        goTo("build");
    };

    const next = async () => {
        const target = getNextStep(step, formData.sourceType, includeVariables);
        if (!target) return;
        if (target === "branch" && !(await loadBranches())) return;
        goTo(target);
    };

    const asksPassword = needsPassword(step, formData, app);
    const nextDisabled =
        asksPassword ||
        isNextDisabled(step, formData, publicKey, [
            isLoadingBranches,
            isLoadingRepositories,
            isEnsuringKey,
            isDetectingDockerfile,
        ]);

    const stepContent: Record<StepId, ReactNode> = {
        source: (
            <SourceTypeStep
                value={formData.sourceType as SourceType}
                canUseGitSources={canUseGitSources}
                onChange={chooseSourceType}
            />
        ),
        "git-url": (
            <GitHttpsUrlStep
                formData={formData}
                connections={gitConnections}
                showCredentials={showCredentials.git}
                showToken={showGitToken}
                setShowToken={setShowGitToken}
                asksToken={asksPassword}
                onChange={changeRepository}
                isLoadingBranches={isLoadingBranches}
                branchError={branchError}
                onRetry={loadBranches}
            />
        ),
        "github-repository": (
            <GitHubRepositoryStep
                formData={formData}
                installations={githubInstallations}
                repositories={githubRepositories}
                isLoading={isLoadingRepositories}
                error={repositoryError}
                onInstallationChange={selectGitHubInstallation}
                onRepositoryChange={selectGitHubRepository}
                onRetry={() => void loadRepositories()}
            />
        ),
        "ssh-url": (
            <GitSshUrlStep
                formData={formData}
                publicKey={publicKey}
                isEnsuringKey={isEnsuringKey}
                isLoadingBranches={isLoadingBranches}
                branchError={branchError}
                onChange={changeRepository}
                onRegenerate={Actions.handler(regenerateKey)}
                onRetry={loadBranches}
            />
        ),
        branch: (
            <GitBranchStep branches={branches} selectedBranch={formData.gitBranch ?? ""} onSelect={selectGitBranch} />
        ),
        build: (
            <SourceBuildStep
                formData={formData}
                isDetecting={isDetectingDockerfile}
                dockerfileMissing={dockerfileMissing}
                onBuildMethodChange={(buildMethod) => void selectBuildMethod(buildMethod)}
                onChange={updateFormData}
            />
        ),
        variables: <VariablesStep value={envVars} onChange={setEnvVars} />,
        "container-image": (
            <ContainerImageStep
                formData={formData}
                connections={registryConnections}
                showCredentials={showCredentials.registry}
                showPassword={showRegistryPassword}
                setShowPassword={setShowRegistryPassword}
                asksPassword={asksPassword}
                onChange={updateFormData}
            />
        ),
        summary: (
            <SourceSummaryStep
                formData={formData}
                variableCount={variableCount}
                publicKey={publicKey}
                showGitToken={showGitToken}
                setShowGitToken={setShowGitToken}
                showRegistryPassword={showRegistryPassword}
                setShowRegistryPassword={setShowRegistryPassword}
            />
        ),
    };

    return (
        <>
            <DialogHeader>
                <DialogTitle>{getStepTitle(step, formData.sourceType)}</DialogTitle>
                <DialogDescription>{getStepDescription(step)}</DialogDescription>
            </DialogHeader>

            <DialogBody className="space-y-6">
                <AppSourceWizardProgress step={step} formData={formData} includeVariables={includeVariables} />
                {stepContent[step]}
            </DialogBody>

            <WizardFooter
                step={step}
                canGoBack={history.length > 0}
                goBack={goBack}
                pendingSaveAction={pendingSaveAction}
                save={save}
                next={next}
                nextDisabled={nextDisabled}
                loading={isLoadingBranches || isDetectingDockerfile}
            />
        </>
    );
}

/** The build step for the form's values, with the defaults a new source starts from. */
function SourceBuildStep({
    formData,
    isDetecting,
    dockerfileMissing,
    onBuildMethodChange,
    onChange,
}: {
    formData: AppSourceInfoInputModel;
    isDetecting: boolean;
    dockerfileMissing: boolean;
    onBuildMethodChange: (buildMethod: AppBuildMethod) => void;
    onChange: (patch: Partial<AppSourceInfoInputModel>) => void;
}) {
    return (
        <BuildStep
            buildMethod={(formData.buildMethod as AppBuildMethod | undefined) ?? "AUTOMATIC"}
            rootDirectory={formData.rootDirectory ?? ""}
            dockerfilePath={formData.dockerfilePath ?? defaultDockerfilePath}
            isDetecting={isDetecting}
            missingOnBranch={dockerfileMissing ? (formData.gitBranch ?? undefined) : undefined}
            onBuildMethodChange={onBuildMethodChange}
            onRootDirectoryChange={(rootDirectory) => onChange({ rootDirectory })}
            onDockerfilePathChange={(dockerfilePath) => onChange({ dockerfilePath })}
        />
    );
}

function WizardFooter({
    step,
    canGoBack,
    goBack,
    pendingSaveAction,
    save,
    next,
    nextDisabled,
    loading,
}: {
    step: StepId;
    canGoBack: boolean;
    goBack: () => void;
    pendingSaveAction: "save" | "deploy" | null;
    save: (deploy: boolean) => Promise<void>;
    next: () => Promise<void>;
    nextDisabled: boolean;
    loading: boolean;
}) {
    return (
        <DialogFooter>
            <SharedWizardFooter onBack={canGoBack ? goBack : undefined} backDisabled={pendingSaveAction !== null}>
                {step === "summary" ? (
                    <SaveDeployActions save={save} />
                ) : step === "branch" ? null : (
                    <Button type="button" onClick={Actions.handler(next)} disabled={nextDisabled}>
                        {loading && <Loader />}
                        Continue
                    </Button>
                )}
            </SharedWizardFooter>
        </DialogFooter>
    );
}
