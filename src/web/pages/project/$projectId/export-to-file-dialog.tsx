import { useCallback, useMemo, useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { GitHubInstallationViewModel } from "@/shared/model/github-app.model";
import type { ServerActionResult } from "@/shared/model/server-action-error-return.model";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { Button } from "@/web/components/ui/button";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/web/components/ui/dialog";
import { Label } from "@/web/components/ui/label";
import { Link } from "@/web/components/ui/link";
import { SkeletonRows } from "@/web/components/ui/skeleton";
import { Spinner } from "@/web/components/ui/spinner";
import { useApiContext } from "@/web/lib/api/api-provider";
import { plainFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useActionQuery } from "@/web/lib/hooks/use-action-query";
import { toastFileProposal } from "@/web/pages/project/stack/$stackId/file-proposal-toast";
import { asActionResult } from "../app/$appId/use-app-setting-save";

type RepositoryOption = { value: string; label: string; installationId: string; repositoryId: string };

/**
 * Writes the Environment's Apps as a fastploy.yaml and opens a pull request that adds it to a GitHub
 * repository the person picks, so the Environment can be managed from the file afterwards.
 */
export function ExportToFileDialog({
    open,
    onOpenChange,
    projectId,
    environment,
    installations,
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    projectId: string;
    environment?: { id: string; name: string };
    /** The organization's GitHub App installations; suspended and removed ones are left out. */
    installations: GitHubInstallationViewModel[];
}) {
    // One list per set of installations, so the repositories load once while the dialog is open.
    const active = useMemo(
        () => installations.filter(({ suspendedAt, removedAt }) => !suspendedAt && !removedAt),
        [installations],
    );
    if (!environment) return null;
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent size="sm">
                <DialogHeader>
                    <DialogTitle>Export to fastploy.yaml</DialogTitle>
                    <DialogDescription>
                        Opens a pull request that adds {environment.name}'s Apps as fastploy.yaml to a repository.
                    </DialogDescription>
                </DialogHeader>
                {active.length > 0 ? (
                    <ExportForm
                        projectId={projectId}
                        environmentId={environment.id}
                        installations={active}
                        close={() => onOpenChange(false)}
                    />
                ) : (
                    <>
                        <DialogBody>
                            <p className="text-copy-14 text-muted-foreground">
                                Connect GitHub in{" "}
                                <Link href="/settings/integrations" className="underline underline-offset-2">
                                    Integrations
                                </Link>{" "}
                                first.
                            </p>
                        </DialogBody>
                        <DialogFooter>
                            <Button variant="outline" onClick={() => onOpenChange(false)}>
                                Cancel
                            </Button>
                        </DialogFooter>
                    </>
                )}
            </DialogContent>
        </Dialog>
    );
}

/** The repositories every installation can reach, as one list to pick from. */
function useRepositories(projectId: string, installations: GitHubInstallationViewModel[]) {
    const { client } = useApiContext();
    const query = useCallback(async (): Promise<ServerActionResult<unknown, RepositoryOption[]>> => {
        const lists = await Promise.all(
            installations.map(async (installation) => {
                // An installation GitHub refuses, such as a suspended one, adds no repositories.
                const repositories = await client
                    .call(appContracts.listGitHubRepositories, {
                        query: { installationId: installation.id, projectId },
                    })
                    .catch(() => []);
                return repositories.map((repository) => ({
                    value: `${installation.id}:${repository.id}`,
                    label: repository.fullName,
                    installationId: installation.id,
                    repositoryId: repository.id,
                }));
            }),
        );
        return { status: "success", data: lists.flat() };
    }, [client, projectId, installations]);
    return useActionQuery(query, "Couldn't read the repositories from GitHub.");
}

function ExportForm({
    projectId,
    environmentId,
    installations,
    close,
}: {
    projectId: string;
    environmentId: string;
    installations: GitHubInstallationViewModel[];
    close: () => void;
}) {
    const { state, value: repositories, refresh } = useRepositories(projectId, installations);
    const [selected, setSelected] = useState("");
    const [pending, setPending] = useState(false);
    const exporting = useApiMutation(appContracts.exportEnvironmentToRepository, { problems: "caller" });
    const repository = repositories?.find((option) => option.value === selected);

    const submit = async () => {
        if (!repository) return;
        setPending(true);
        try {
            const body = {
                environmentId,
                githubAppInstallationId: repository.installationId,
                githubRepositoryId: repository.repositoryId,
            };
            const result = await asActionResult(() => exporting.mutateAsync({ params: { projectId }, body }));
            toastFileProposal(result, `Merging it adds fastploy.yaml to ${repository.label}.`);
            if (result.status === "success") close();
        } finally {
            setPending(false);
        }
    };

    return (
        <form
            className="contents"
            action={() => {
                if (!pending) void submit();
            }}
        >
            <DialogBody className="space-y-3">
                <Label htmlFor="export-repository">Repository</Label>
                {state.error ? (
                    <ErrorBlock presentation={plainFailure(state.error)} onRetry={refresh} />
                ) : !repositories ? (
                    <SkeletonRows label="Loading repositories" />
                ) : (
                    <ChoiceSelect
                        value={selected}
                        onValueChange={setSelected}
                        placeholder={repositories.length > 0 ? "Select a repository" : "No repositories"}
                        disabled={repositories.length === 0}
                        triggerProps={{ id: "export-repository" }}
                        options={repositories}
                    />
                )}
            </DialogBody>
            <DialogFooter>
                <Button type="button" variant="outline" onClick={close}>
                    Cancel
                </Button>
                <Button type="submit" disabled={!repository || pending}>
                    {pending && <Spinner />}
                    Open pull request
                </Button>
            </DialogFooter>
        </form>
    );
}
