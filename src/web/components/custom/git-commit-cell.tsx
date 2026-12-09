import { Code } from "@/web/components/custom/code";
import { cn } from "@/web/lib/utils/utils";

export function GitCommitCell({ commit, message }: { commit?: string | null; message?: string | null }) {
    if (!commit && !message) return <span className="text-muted-foreground text-sm">—</span>;
    return (
        <div className="flex min-w-0 items-center gap-2">
            {commit && (
                <Code copyValue={commit} label="commit SHA">
                    {commit.slice(0, 7)}
                </Code>
            )}
            {message && (
                // The SHA carries the commit on narrow screens, so its message steps aside for the table's
                // later columns instead of pushing them out of view.
                <span
                    className={cn(
                        "max-w-[240px] truncate text-muted-foreground text-sm",
                        commit ? "hidden desktop:block" : "block",
                    )}
                    title={message}
                >
                    {message}
                </span>
            )}
        </div>
    );
}
