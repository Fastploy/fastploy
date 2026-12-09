import { IconArrowRight, IconChevronRight } from "@tabler/icons-react";
import type { OutputOf } from "@/shared/api/client";
import type { appContracts } from "@/shared/contracts/app";
import type { DateFormat } from "@/shared/format/date";
import { CopyButton } from "@/web/components/custom/copy-button";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { renderMarkdown } from "@/web/pages/docs/docs-markdown";

type DependencyOverview = OutputOf<typeof appContracts.listOperatorDependencies>[number];
type Checked = Exclude<DependencyOverview, { error: string }>;
type Release = Checked["newer"][number];

const updateLabels: Record<Checked["update"], string> = {
    CURRENT: "Current",
    PATCH: "Patch release",
    MINOR: "Minor release",
    MAJOR: "Major release",
};

const EXTERNAL_LINK = "text-copy-13 text-info underline decoration-info/40 underline-offset-4 hover:decoration-info";

function UpdateBadge({ dependency }: { dependency: DependencyOverview }) {
    if ("error" in dependency) return <StatusBadge tone="neutral">Not checked</StatusBadge>;
    return (
        <StatusBadge tone={dependency.update === "CURRENT" ? "success" : "warning"}>
            {updateLabels[dependency.update]}
        </StatusBadge>
    );
}

/**
 * Release notes as plain Markdown for the docs renderer: no HTML comments, and headings as bold lines, since the
 * docs turn a heading into a link and a heading holding a link (GitHub's "2.43.4 (2026-10-12)") would nest them.
 */
function releaseNotesMarkdown(notes: string) {
    return notes.replace(/<!--[\s\S]*?-->/g, "").replace(/^#{1,6}[ \t]+(.+?)[ \t#]*$/gm, "**$1**");
}

/** GitHub release notes, as the docs render Markdown: React elements only, so no HTML from upstream runs. */
function ReleaseNotes({ notes }: { notes: string }) {
    const { body } = renderMarkdown(releaseNotesMarkdown(notes));
    return <div className="max-w-[72ch] border-t px-4 pb-2 text-copy-14 [&_p]:text-copy-14">{body}</div>;
}

function ReleaseItem({ release, formatDate }: { release: Release; formatDate: DateFormat["formatDate"] }) {
    const heading = (
        <>
            <code className="font-mono text-copy-13">{release.tag}</code>
            {release.publishedAt && (
                <span className="whitespace-nowrap text-copy-13 text-muted-foreground">
                    {formatDate(release.publishedAt)}
                </span>
            )}
            {release.security && <StatusBadge tone="destructive">Security</StatusBadge>}
            <a
                href={release.url}
                target="_blank"
                rel="noreferrer"
                className={`ml-auto whitespace-nowrap ${EXTERNAL_LINK}`}
            >
                Release notes ↗
            </a>
        </>
    );
    if (!release.notes) return <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3">{heading}</li>;
    return (
        <li>
            <details className="group/notes">
                <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 hover:bg-surface-hover [&::-webkit-details-marker]:hidden">
                    <IconChevronRight
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-tertiary transition-transform duration-fast group-open/notes:rotate-90"
                    />
                    {heading}
                </summary>
                <ReleaseNotes notes={release.notes} />
            </details>
        </li>
    );
}

function Details({ dependency, formatDate }: { dependency: DependencyOverview; formatDate: DateFormat["formatDate"] }) {
    const pinned = (
        <p className="text-copy-13 text-muted-foreground">
            Pinned in <span className="font-mono text-foreground">{dependency.pinnedIn}</span>.{" "}
            <a href={dependency.releasesPage} target="_blank" rel="noreferrer" className={EXTERNAL_LINK}>
                All releases ↗
            </a>
        </p>
    );
    if ("error" in dependency)
        return (
            <div className="space-y-2">
                <p className="text-copy-13 text-danger">Couldn't check upstream: {dependency.error}</p>
                {pinned}
            </div>
        );
    if (!dependency.newer.length)
        return (
            <div className="space-y-2">
                <p className="text-copy-13">{dependency.current} is the newest release.</p>
                {pinned}
            </div>
        );
    return (
        <div className="space-y-3">
            {pinned}
            <div className="flex items-center gap-1 text-copy-13 text-muted-foreground">
                Prompt for a coding agent, with every release note
                <CopyButton value={dependency.agentPrompt ?? ""} label="agent prompt" />
            </div>
            <ul className="divide-y rounded-lg border">
                {dependency.newer.map((release) => (
                    <ReleaseItem key={release.tag} release={release} formatDate={formatDate} />
                ))}
            </ul>
        </div>
    );
}

/** One dependency: the pinned version against upstream's newest, opening to every newer release and its notes. */
export function DependencyRow({ dependency }: { dependency: DependencyOverview }) {
    const { formatDate } = useDateFormat();
    const newer = "error" in dependency ? [] : dependency.newer;
    return (
        <details className="group">
            <summary className="flex cursor-pointer list-none items-center gap-3 px-3 py-3 hover:bg-surface-hover [&::-webkit-details-marker]:hidden">
                <IconChevronRight
                    aria-hidden="true"
                    className="size-4 shrink-0 text-tertiary transition-transform duration-fast group-open:rotate-90"
                />
                <div className="min-w-0 flex-1">
                    <div className="text-label-14">{dependency.name}</div>
                    <div className="truncate text-copy-13 text-muted-foreground">{dependency.purpose}</div>
                </div>
                <div className="flex shrink-0 items-center gap-2 font-mono text-copy-13">
                    <span>{dependency.current}</span>
                    {newer[0] && (
                        <>
                            <IconArrowRight aria-label="newest" className="size-3.5 text-tertiary" />
                            <span>{newer[0].tag}</span>
                        </>
                    )}
                </div>
                <div className="flex w-36 shrink-0 justify-end gap-2 max-md:hidden">
                    {newer.some((release) => release.security) && (
                        <StatusBadge tone="destructive">Security</StatusBadge>
                    )}
                    <UpdateBadge dependency={dependency} />
                </div>
            </summary>
            <div className="border-t bg-surface-input/40 py-3 pr-3 pl-12">
                <Details dependency={dependency} formatDate={formatDate} />
            </div>
        </details>
    );
}
