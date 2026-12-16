import type { TablerIcon as IconComponent } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { cn } from "@/web/lib/utils/utils";

/** One read-only row inside a card: a value, a quiet line under it, and an optional action. No box of its own. */
export function ReadonlyInfo({
    icon: Icon,
    value,
    title = value,
    detail,
    accessory,
    action,
    mono = false,
}: {
    icon?: IconComponent;
    value: string;
    /** The full value on hover, when the row shows a shorter one. */
    title?: string;
    detail?: ReactNode;
    /** Beside the value, such as the fastploy.yaml lock. */
    accessory?: ReactNode;
    action?: ReactNode;
    /** Paths, branches, image refs. */
    mono?: boolean;
}) {
    return (
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-1 basis-40 items-center gap-3">
                {Icon && <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />}
                <div className="min-w-0">
                    <p className="flex min-w-0 items-center gap-2">
                        <span className={cn("truncate text-label-14", mono && "font-mono")} title={title}>
                            {value}
                        </span>
                        {accessory}
                    </p>
                    {detail && <p className="truncate text-copy-13 text-muted-foreground">{detail}</p>}
                </div>
            </div>
            {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
        </div>
    );
}
