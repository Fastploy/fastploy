import { IconArrowRight, IconArrowUpRight, IconChevronRight } from "@tabler/icons-react";
import type { OutputOf } from "@/shared/api/client";
import type { appContracts } from "@/shared/contracts/app";
import { CopyButton } from "@/web/components/custom/copy-button";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { renderMarkdown } from "@/web/pages/docs/docs-markdown";
import { MARKS, Word } from "../../console-ui";

export type DependencyOverview = OutputOf<typeof appContracts.listOperatorDependencies>[number];
type Checked = Exclude<DependencyOverview, { error: string }>;
type Release = Checked["newer"][number];

const UPDATE_LABELS: Record<Exclude<Checked["update"], "CURRENT">, string> = {
    PATCH: "Patch release",
    MINOR: "Minor release",
    MAJOR: "Major release",
};

export const newerOf = (dependency: DependencyOverview) => ("error" in dependency ? [] : dependency.newer);
export const hasSecurityFix = (dependency: DependencyOverview) => newerOf(dependency).some((release) => release.security);

function UpdateState({ dependency }: { dependency: DependencyOverview }) {
    if ("error" in dependency) return <span className="chip">Not checked</span>;
    if (dependency.update === "CURRENT") return <Word mark={MARKS.check}>Current</Word>;
    return <span className="chip chip-warn">{UPDATE_LABELS[dependency.update]}</span>;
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
    return <div className="op-notes">{body}</div>;
}

function ReleaseItem({ release, open }: { release: Release; open: boolean }) {
    return (
        <details className="op-rel" open={open && Boolean(release.notes)}>
            <summary className="focus-visible:focus-ring-inset">
                <IconChevronRight aria-hidden />
                <span className="mono">{release.tag}</span>
                {release.publishedAt && <RelativeTime at={release.publishedAt} className="op-when" />}
                {release.security && <span className="chip chip-danger">Security</span>}
                <a
                    className="btn btn-xs btn-ghost"
                    href={release.url}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={`Release notes for ${release.tag}`}
                >
                    <span className="op-t">Release notes</span>
                    <IconArrowUpRight aria-hidden />
                </a>
            </summary>
            {release.notes ? (
                <ReleaseNotes notes={release.notes} />
            ) : (
                <div className="op-notes op-off">No notes with this release.</div>
            )}
        </details>
    );
}

export function AllReleases({ dependency }: { dependency: DependencyOverview }) {
    return (
        <a className="btn btn-sm" href={dependency.releasesPage} target="_blank" rel="noreferrer">
            All releases
            <IconArrowUpRight aria-hidden />
        </a>
    );
}

/** What one dependency is pinned to and every newer release; under its row (`inline`) the row already names it. */
export function DependencyDetail({ dependency, inline }: { dependency: DependencyOverview; inline?: boolean }) {
    const newer = newerOf(dependency);
    return (
        <div className="op-dep-detail">
            <p>
                {!inline && `${dependency.purpose}. `}Pinned in <span className="mono">{dependency.pinnedIn}</span>.
            </p>
            {inline && (
                <div className="op-links">
                    <AllReleases dependency={dependency} />
                </div>
            )}
            {"error" in dependency ? (
                <p className="danger-text">Couldn't check upstream: {dependency.error}</p>
            ) : !newer.length ? (
                <p>
                    <span className="mono">{dependency.current}</span> is the newest release.
                </p>
            ) : (
                <>
                    <div className="op-prompt">
                        <span>Prompt for a coding agent, with every release note</span>
                        <CopyButton value={dependency.agentPrompt ?? ""} label="Copy agent prompt" />
                    </div>
                    <div className="list-group">
                        {newer.map((release, index) => (
                            <ReleaseItem key={release.tag} release={release} open={index === 0} />
                        ))}
                    </div>
                </>
            )}
        </div>
    );
}

/** One dependency as a row: what it does, the pinned version against upstream's newest, and its state. */
export function DependencyRow({
    dependency,
    selected,
    onSelect,
}: {
    dependency: DependencyOverview;
    selected: boolean;
    onSelect: () => void;
}) {
    const newer = newerOf(dependency);
    return (
        <>
            <button
                type="button"
                className="op-dep focus-visible:focus-ring-inset"
                aria-expanded={selected}
                aria-controls="dependency-pane"
                onClick={onSelect}
            >
                <span className="stack-2">
                    <span>{dependency.name}</span>
                    <span>{dependency.purpose}</span>
                </span>
                <span className="op-ver">
                    {dependency.current}
                    {newer[0] && (
                        <>
                            <IconArrowRight aria-label="newest" />
                            <b>{newer[0].tag}</b>
                        </>
                    )}
                </span>
                <span className="op-chips">
                    {hasSecurityFix(dependency) && <span className="chip chip-danger">Security</span>}
                    <UpdateState dependency={dependency} />
                </span>
            </button>
            <div className={selected ? "op-dep-inline op-open" : "op-dep-inline"}>
                {selected && <DependencyDetail dependency={dependency} inline />}
            </div>
        </>
    );
}
