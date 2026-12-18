import type { ContainerRegistryConnection, GitConnection } from "@prisma/client";

import { IconBrandGithubFilled as GithubIcon, IconBrandGit as GitIcon } from "@tabler/icons-react";
import type { ReactNode } from "react";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { AppVariablesFormModel } from "@/shared/model/env-edit.model";
import type { GitHubInstallationViewModel } from "@/shared/model/github-app.model";
import { ServerActionResult } from "@/shared/model/server-action-error-return.model";
import { isConfiguredSource } from "@/shared/utils/git-source.utils";
import { pullConnectionForApp } from "@/shared/utils/registry-host.utils";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { ReadonlyInfo } from "@/web/components/custom/readonly-info";
import { Button } from "@/web/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/web/components/ui/card";
import { useDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { imageReferenceLabel } from "@/web/lib/utils/app-source.utils";
import { FileMark, useFileGuardedSave } from "../managed-by-file";
import { AppSourceWizardDialog } from "./app-source-wizard/app-source-wizard-dialog";
import { PublicDeployKeyDialog } from "./app-source-wizard/public-deploy-key-dialog";

/** What the wizard may change and fastploy.yaml's `image` or `build` sets. */
const SOURCE_FIELDS = [
    "sourceType",
    "buildMethod",
    "gitUrl",
    "gitBranch",
    "githubAppInstallationId",
    "githubRepositoryId",
    "githubRepositoryOwner",
    "githubRepositoryName",
    "containerImageSource",
    "containerRegistryConnectionId",
    "containerRegistryUsername",
];

export default function GeneralAppSource({
    app,
    readonly,
    gitSshPublicKey,
    registryConnections,
    gitConnections,
    githubInstallations,
    variables,
    branchApart = false,
}: {
    app: AppExtendedModel;
    readonly: boolean;
    /** The branch has its own setting below, so the repository's row leaves it out rather than say it twice. */
    branchApart?: boolean;
    gitSshPublicKey?: string;
    registryConnections: ContainerRegistryConnection[];
    gitConnections: GitConnection[];
    githubInstallations: GitHubInstallationViewModel[];
    /** The App's variables form, present for users who can change the App. */
    variables?: AppVariablesFormModel;
}) {
    const openDialog = useDialog((state) => state.openDialog);
    const configured = isConfiguredSource(app);
    const guarded = useFileGuardedSave(app.id);

    // The choice comes before the wizard, so a wizard closed without saving still leaves the source marked as differing from fastploy.yaml until the file applies again.
    const openSourceWizard = () =>
        guarded(SOURCE_FIELDS, async () => {
            const saved = await openDialog(
                <AppSourceWizardDialog
                    app={app}
                    gitSshPublicKey={gitSshPublicKey}
                    registryConnections={registryConnections}
                    gitConnections={gitConnections}
                    githubInstallations={githubInstallations}
                    variables={variables}
                />,
                {
                    width: "calc(100vw - 2rem)",
                    maxWidth: "760px",
                    maxHeight: "90vh",
                },
            );
            return new ServerActionResult<never, never>(saved === true ? "success" : "");
        });

    return (
        <Card>
            <CardHeader>
                <CardTitle>Source</CardTitle>
            </CardHeader>
            <CardContent>
                {configured ? (
                    <ConfiguredSource
                        app={app}
                        branchApart={branchApart}
                        gitSshPublicKey={gitSshPublicKey}
                        registryConnections={registryConnections}
                        change={
                            !readonly && (
                                <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    onClick={() => void openSourceWizard()}
                                >
                                    Change
                                </Button>
                            )
                        }
                    />
                ) : (
                    <ReadonlyInfo
                        value="No source"
                        accessory={<FileMark fields={SOURCE_FIELDS} />}
                        action={
                            !readonly && (
                                <Button type="button" size="sm" onClick={() => void openSourceWizard()}>
                                    Connect source
                                </Button>
                            )
                        }
                    />
                )}
            </CardContent>
        </Card>
    );
}

/**
 * The repository and its branch, unless the branch has its own setting, or the image and how it is pulled, on one
 * row.
 */
function ConfiguredSource({
    app,
    branchApart,
    gitSshPublicKey,
    registryConnections,
    change,
}: {
    app: AppExtendedModel;
    branchApart: boolean;
    gitSshPublicKey?: string;
    registryConnections: ContainerRegistryConnection[];
    change: ReactNode;
}) {
    const lock = <FileMark fields={SOURCE_FIELDS} />;
    if (app.sourceType === "CONTAINER") {
        const image = app.containerImageSource ?? "";
        return (
            <ReadonlyInfo
                icon={ProductIcon.containerImage}
                value={imageReferenceLabel(image)}
                title={image}
                detail={pullDetail(app, registryConnections)}
                accessory={lock}
                action={change}
                mono
            />
        );
    }
    const repository = app.githubRepositoryOwner
        ? `${app.githubRepositoryOwner}/${app.githubRepositoryName}`
        : (app.gitUrl ?? "");
    return (
        <ReadonlyInfo
            icon={app.sourceType === "GITHUB" ? GithubIcon : GitIcon}
            value={repository}
            detail={branchApart ? undefined : app.gitBranch}
            accessory={lock}
            action={
                <>
                    {app.sourceType === "GIT_SSH" && gitSshPublicKey && <DeployKeyButton publicKey={gitSshPublicKey} />}
                    {change}
                </>
            }
            mono={!app.githubRepositoryOwner}
        />
    );
}

function DeployKeyButton({ publicKey }: { publicKey: string }) {
    const openDialog = useDialog((state) => state.openDialog);
    return (
        <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={Actions.handler(() =>
                openDialog(<PublicDeployKeyDialog publicKey={publicKey} />, { width: "680px" }),
            )}
        >
            Deploy key
        </Button>
    );
}

/**
 * Which credentials pull the image at the next deploy. People who can only read the App get a set username as "",
 * so this compares with null.
 */
function pullDetail(app: AppExtendedModel, connections: ContainerRegistryConnection[]) {
    const connection = pullConnectionForApp(app, connections);
    if (connection) return `via ${connection.name}`;
    return app.containerRegistryUsername != null ? "via saved credentials" : "Public image";
}
