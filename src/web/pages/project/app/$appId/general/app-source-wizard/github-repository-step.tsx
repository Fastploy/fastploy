import { IconCheck as Check, IconGitBranch as GitBranch, IconLockFilled as LockKeyhole } from "@tabler/icons-react";
import { useEffect } from "react";
import type { AppSourceInfoInputModel } from "@/shared/model/app-source-info.model";
import type { GitHubInstallationViewModel, GitHubRepositoryViewModel } from "@/shared/model/github-app.model";
import { Button } from "@/web/components/ui/button";
import {
    Command,
    CommandEmpty,
    CommandGroup,
    CommandInput,
    CommandItem,
    CommandList,
} from "@/web/components/ui/command";
import { Label } from "@/web/components/ui/label";
import { Link } from "@/web/components/ui/link";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
import { installationSettingsUrl } from "@/web/lib/utils/github-installation.utils";

export function GitHubRepositoryStep({
    formData,
    installations,
    repositories,
    isLoading,
    error,
    onInstallationChange,
    onRepositoryChange,
    onRetry,
}: {
    formData: AppSourceInfoInputModel;
    installations: GitHubInstallationViewModel[];
    repositories: GitHubRepositoryViewModel[];
    isLoading: boolean;
    error: string | null;
    onInstallationChange: (installationId: string) => void;
    onRepositoryChange: (repository: GitHubRepositoryViewModel) => void;
    onRetry: () => void;
}) {
    const active = installations.filter(({ suspendedAt, removedAt }) => !suspendedAt && !removedAt);
    const onlyInstallation = active.length === 1 ? active[0].id : undefined;
    // One GitHub account leaves nothing to choose.
    useEffect(() => {
        if (onlyInstallation && !formData.githubAppInstallationId) onInstallationChange(onlyInstallation);
    }, [onlyInstallation, formData.githubAppInstallationId, onInstallationChange]);
    const selected = active.find(({ id }) => id === formData.githubAppInstallationId);

    if (active.length === 0) return <ConnectGitHub lost={installations.length > 0} />;

    return (
        <div className="space-y-4">
            <div className="flex flex-col gap-3">
                <Label>GitHub account</Label>
                <Select value={formData.githubAppInstallationId ?? ""} onValueChange={onInstallationChange}>
                    <SelectTrigger>
                        <SelectValue placeholder="Select a GitHub account" />
                    </SelectTrigger>
                    <SelectContent>
                        {active.map((installation) => (
                            <SelectItem key={installation.id} value={installation.id}>
                                {installation.accountLogin}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            </div>

            {formData.githubAppInstallationId && (
                <Command className="rounded-md border">
                    <CommandInput placeholder="Search repositories…" disabled={isLoading} />
                    <CommandList>
                        <CommandEmpty>{isLoading ? "Loading repositories…" : "No repository matches."}</CommandEmpty>
                        <CommandGroup>
                            {repositories.map((repository) => (
                                <CommandItem
                                    key={repository.id}
                                    value={repository.fullName}
                                    className="cursor-pointer"
                                    onSelect={() => onRepositoryChange(repository)}
                                >
                                    {repository.private ? (
                                        <LockKeyhole className="mr-2 size-4" />
                                    ) : (
                                        <GitBranch className="mr-2 size-4" />
                                    )}
                                    <span className="truncate">{repository.fullName}</span>
                                    <Check
                                        className={
                                            repository.id === formData.githubRepositoryId
                                                ? "ml-auto size-4"
                                                : "ml-auto size-4 opacity-0"
                                        }
                                    />
                                </CommandItem>
                            ))}
                        </CommandGroup>
                    </CommandList>
                </Command>
            )}

            {selected && !isLoading && (
                <p className="text-copy-13 text-muted-foreground">
                    Missing a repository?{" "}
                    <a
                        href={installationSettingsUrl(selected)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-foreground underline underline-offset-2"
                    >
                        Give the Fastploy GitHub App access to it
                    </a>{" "}
                    on {selected.accountLogin}, then{" "}
                    <button type="button" className="text-foreground underline underline-offset-2" onClick={onRetry}>
                        reload the list
                    </button>
                    .
                </p>
            )}

            {error && (
                <div className="flex items-center justify-between gap-3 rounded-md border border-destructive/50 p-3">
                    <p className="text-sm text-destructive">{error}</p>
                    <Button type="button" size="sm" variant="outline" onClick={onRetry}>
                        Retry
                    </Button>
                </div>
            )}
        </div>
    );
}

/**
 * No GitHub account to build from: none was connected yet, or GitHub uninstalled or suspended the app on every
 * one. Owners and admins connect GitHub under Integrations.
 */
function ConnectGitHub({ lost }: { lost: boolean }) {
    return (
        <div className="flex min-h-40 flex-col items-center justify-center gap-3 rounded-md border border-dashed p-6 text-center">
            <GitBranch className="size-6 text-muted-foreground" />
            <div>
                <p className="text-label-14">{lost ? "Install the GitHub App again" : "Connect GitHub first"}</p>
                <p className="text-sm text-muted-foreground">
                    {lost
                        ? "GitHub uninstalled or suspended the Fastploy GitHub App on every connected account."
                        : "Install the Fastploy GitHub App, then return here."}{" "}
                    An Organization owner or admin does this under Integrations.
                </p>
            </div>
            <Button variant="secondary" asChild>
                <Link href="/settings/integrations">Open Integrations</Link>
            </Button>
        </div>
    );
}
