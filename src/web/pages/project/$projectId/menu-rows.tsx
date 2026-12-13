import { IconChevronRight as ChevronRight, IconLoader2 as Loader } from "@tabler/icons-react";
import type { ComponentType, ReactNode } from "react";
import { CommandItem } from "@/web/components/ui/command";
import { cn } from "@/web/lib/utils/utils";

/** What stands in for a page's rows while they load. */
export function LoadingRow({ label }: { label: string }) {
    return (
        <p className="flex items-center gap-2 px-3 py-4 text-copy-13 text-muted-foreground" role="status">
            <Loader className="size-4 animate-spin" aria-hidden /> {label}…
        </p>
    );
}

/** One row of a New menu page; `actions` replace the hint on the selected row. */
export function Row({
    icon: Icon,
    label,
    detail,
    hint,
    value,
    next,
    mono,
    busy,
    disabled,
    actions,
    onSelect,
}: {
    icon: ComponentType<{ className?: string }>;
    label: string;
    detail?: string;
    hint?: string;
    value?: string;
    next?: boolean;
    mono?: boolean;
    busy?: boolean;
    disabled?: boolean;
    actions?: ReactNode;
    onSelect: () => void;
}) {
    return (
        <CommandItem
            value={value ?? label}
            disabled={disabled}
            onSelect={onSelect}
            className="group h-11 gap-3 rounded-lg px-3 text-label-14 data-[selected=true]:bg-surface-active"
        >
            <Icon className="text-muted-foreground" />
            <span className={cn("min-w-0 truncate text-foreground", mono && "font-mono text-label-13")}>{label}</span>
            {detail && <span className="min-w-0 truncate text-copy-13 text-muted-foreground">{detail}</span>}
            <span className="ml-auto flex shrink-0 items-center gap-2 text-label-12 text-muted-foreground">
                {busy ? <Loader className="animate-spin" /> : (actions ?? hint)}
                {next && !busy && <ChevronRight />}
            </span>
        </CommandItem>
    );
}
