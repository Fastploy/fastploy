import { IconGitBranch as Branch } from "@tabler/icons-react";
import { useId, useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import { isRepositoryPath } from "@/shared/model/app-build-config.model";
import type { GitHubInstallationViewModel, GitHubRepositoryViewModel } from "@/shared/model/github-app.model";
import { CommandEmpty, CommandGroup } from "@/web/components/ui/command";
import { Input } from "@/web/components/ui/input";
import { useApiQuery } from "@/web/lib/api/use-api";
import { LoadingRow, Row } from "./menu-rows";
import { QuickActions } from "./quick-actions";
import { branchBusyKey, type QuickNext } from "./quick-actions.utils";

export type PickedRepository = { installation: GitHubInstallationViewModel; repository: GitHubRepositoryViewModel };
/** Adds the App from the repository on this branch and root directory, then deploys it or opens its Variables. */
export type AddFromBranch = (branch: string, rootDirectory: string, next: QuickNext) => void;

/**
 * The New menu's step after a repository: its branches, the default one first and selected, so Enter deploys it as
 * before, and the folder its App lives in for a repository that holds several.
 */
export function RepositoryBranchPage({
    projectId,
    picked: { installation, repository },
    busy,
    add,
}: {
    /** Without one, the Project is created with the App. */
    projectId?: string;
    picked: PickedRepository;
    busy?: string;
    add: AddFromBranch;
}) {
    const [rootDirectory, setRootDirectory] = useState("");
    const rootId = useId();
    const branches = useApiQuery(appContracts.listGitHubBranches, {
        query: {
            projectId,
            githubAppInstallationId: installation.id,
            githubRepositoryId: repository.id,
            githubRepositoryOwner: repository.owner,
            githubRepositoryName: repository.name,
        },
    });
    const root = rootDirectory.trim();
    const rootInvalid = !isRepositoryPath(root);
    const pick = (branch: string, next: QuickNext) => {
        if (!rootInvalid) add(branch, root, next);
    };
    // The default branch is always there to deploy, also when GitHub can't list the others.
    const names = branches.data?.length ? branches.data : [repository.defaultBranch];

    return (
        <>
            <div className="space-y-1 px-3 pt-1 pb-3">
                <div className="flex items-center gap-2 text-copy-13 text-muted-foreground">
                    <label htmlFor={rootId} className="shrink-0">
                        Root directory
                    </label>
                    <Input
                        id={rootId}
                        className="h-7 font-mono"
                        value={rootDirectory}
                        placeholder="The repository root, or a folder like apps/web"
                        aria-invalid={rootInvalid}
                        onChange={(event) => setRootDirectory(event.target.value)}
                        // The menu's keys are for its rows: Enter here must not deploy, nor Home and End move the
                        // selection. Escape still goes back.
                        onKeyDown={(event) => {
                            if (event.key !== "Escape") event.stopPropagation();
                        }}
                    />
                </div>
                {rootInvalid && (
                    <p className="text-copy-13 text-danger">Root directory must be a folder inside the repository.</p>
                )}
                {Boolean(branches.error) && (
                    <p className="text-copy-13 text-muted-foreground">
                        Couldn't list the branches of {repository.name}. Its default branch deploys.
                    </p>
                )}
            </div>
            {!branches.isLoading && <CommandEmpty>No branch matches.</CommandEmpty>}
            {branches.isLoading ? (
                <LoadingRow label="Loading branches" />
            ) : (
                <CommandGroup heading={`Branch of ${repository.fullName}`}>
                    {names.map((branch) => (
                        <Row
                            key={branch}
                            value={branch}
                            icon={Branch}
                            label={branch}
                            mono
                            detail={branch === repository.defaultBranch ? "default branch" : undefined}
                            busy={busy === branchBusyKey(repository, branch)}
                            disabled={rootInvalid}
                            actions={<QuickActions onVariablesFirst={() => pick(branch, "variables")} />}
                            onSelect={() => pick(branch, "deploy")}
                        />
                    ))}
                </CommandGroup>
            )}
        </>
    );
}
