import { CopyButton } from "@/web/components/custom/copy-button";
import { cn } from "@/web/lib/utils/utils";

/**
 * What a Deployment or build ran, in two quiet lines: a mono SHA or tag, then the commit message or
 * digest. Copy shows on hover, so a long list is not a column of icons.
 */
export function SourceCell({
    value,
    copyValue,
    label,
    detail,
    detailMono = false,
    marker,
}: {
    value?: string | null;
    copyValue?: string;
    label: string;
    detail?: string | null;
    detailMono?: boolean;
    marker?: string;
}) {
    if (!value && !detail) return <span className="text-copy-13 text-muted-foreground">—</span>;
    return (
        <div className="group/source min-w-0 max-w-[220px]">
            {value && (
                <div className="flex h-5 items-center gap-1">
                    <span className="font-mono text-copy-13 tabular-nums" title={copyValue}>
                        {value}
                    </span>
                    <CopyButton
                        value={copyValue ?? value}
                        label={label}
                        className="size-5 opacity-0 transition-opacity duration-fast group-hover/source:opacity-100 focus-visible:opacity-100 [&_svg]:size-3.5"
                    />
                    {marker && <span className="text-label-12 text-muted-foreground">{marker}</span>}
                </div>
            )}
            {detail && (
                <span
                    className={cn(
                        "block truncate text-copy-13 text-muted-foreground",
                        detailMono && "font-mono tabular-nums",
                    )}
                    title={detail}
                >
                    {detail}
                </span>
            )}
        </div>
    );
}
