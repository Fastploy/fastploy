import { IconArrowRight as ArrowRight, IconStack2 as StackIcon } from "@tabler/icons-react";
import type { ProjectStackSummary } from "@/shared/contracts/app/projects";
import { stackPath } from "@/shared/utils/dashboard-paths.utils";
import { Link } from "@/web/components/ui/link";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { StatusBadge } from "@/web/components/ui/status-badge";

/** The page loads whole Stack rows, so the repository is there though the canvas's summary type omits it. */
type FileStackSummary = ProjectStackSummary & {
    githubRepositoryOwner?: string | null;
    githubRepositoryName?: string | null;
};

const repositoryOf = ({ githubRepositoryOwner, githubRepositoryName }: FileStackSummary) =>
    githubRepositoryOwner && githubRepositoryName ? `${githubRepositoryOwner}/${githubRepositoryName}` : undefined;

/** The Environment's fastploy.yaml Stacks, as rows above the App list they own. */
export default function StacksList({ stacks }: { stacks: FileStackSummary[] }) {
    return (
        <ListRowGroup aria-label="fastploy.yaml">
            {stacks.map((stack) => {
                const status =
                    stack.lifecycleStatus === "IDLE"
                        ? (stack.deployments[0]?.status ?? stack.drafts[0]?.status ?? "DRAFT")
                        : stack.lifecycleStatus;
                return (
                    <ListRow key={stack.id} asChild density="comfortable" interactive>
                        <Link href={stackPath({ ...stack, stackId: stack.id })} className="group">
                            <span className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-surface-active text-muted-foreground">
                                <StackIcon className="size-4" />
                            </span>
                            <span className="min-w-0 flex-1">
                                <span className="block truncate text-heading-14" title={stack.name}>
                                    {stack.name}
                                </span>
                                <span className="block truncate text-copy-13 text-muted-foreground">
                                    {["fastploy.yaml", repositoryOf(stack)].filter(Boolean).join(" · ")} ·{" "}
                                    {stack.members.length} {stack.members.length === 1 ? "App" : "Apps"}
                                </span>
                            </span>
                            <StatusBadge object="stack" status={status} />
                            <ArrowRight className="size-4 shrink-0 text-muted-foreground transition-transform duration-fast group-hover:translate-x-0.5" />
                        </Link>
                    </ListRow>
                );
            })}
        </ListRowGroup>
    );
}
