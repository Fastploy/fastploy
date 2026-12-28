import { IconArrowLeft as ArrowLeft, IconChevronRight as ChevronRight } from "@tabler/icons-react";
import type { ComponentType, ReactNode } from "react";
import { Button } from "@/web/components/ui/button";
import { CommandItem } from "@/web/components/ui/command";
import { DialogDescription, DialogHeader, DialogTitle } from "@/web/components/ui/dialog";
import { Loader } from "@/web/components/ui/loader";
import { cn } from "@/web/lib/utils/utils";

/** The top of each New menu page: the way back once past the first, what the page adds, and one line on it. */
export function MenuHeader({
    title,
    description,
    mark,
    back,
}: {
    title: string;
    description: ReactNode;
    /** The logo of what is being added, before the title. */
    mark?: ReactNode;
    back?: () => void;
}) {
    return (
        <DialogHeader
            leading={
                (back || mark) && (
                    <span className="flex items-center gap-3">
                        {back && (
                            <Button
                                type="button"
                                variant="outline"
                                size="icon-sm"
                                className="m-0"
                                aria-label="Back"
                                onClick={back}
                            >
                                <ArrowLeft />
                            </Button>
                        )}
                        {mark}
                    </span>
                )
            }
        >
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
    );
}

/** What stands in for a page's rows while they load. */
export function LoadingRow({ label }: { label: string }) {
    return (
        <p className="flex items-center gap-2 px-3 py-4 text-copy-13 text-muted-foreground" role="status">
            <Loader className="size-4" /> {label}…
        </p>
    );
}

/** One row of a New menu page: what it adds, a line on it under its name, and a short fact at its end. */
export function MenuRow({
    icon: Icon,
    image,
    label,
    detail,
    hint,
    value,
    keywords,
    next,
    mono,
    monoHint,
    busy,
    disabled,
    forceMount,
    onSelect,
}: {
    icon?: ComponentType<{ className?: string }>;
    /** Its logo, in place of the icon. */
    image?: string;
    label: string;
    detail?: string;
    hint?: string;
    value?: string;
    keywords?: string[];
    /** It opens another page. */
    next?: boolean;
    mono?: boolean;
    /** The hint is code, such as a branch name. */
    monoHint?: boolean;
    busy?: boolean;
    disabled?: boolean;
    forceMount?: boolean;
    onSelect: () => void;
}) {
    return (
        <CommandItem
            value={value ?? label}
            keywords={keywords}
            forceMount={forceMount}
            disabled={disabled}
            onSelect={onSelect}
            className="add-row"
        >
            <span className={cn("mark", detail && "lg")} aria-hidden="true">
                {image ? <img src={image} alt="" width={20} height={20} /> : Icon && <Icon />}
            </span>
            <span className={cn("grow", detail ? "stack-2" : "truncate")}>
                <span className={cn(mono && "font-mono")}>{label}</span>
                {detail && <span>{detail}</span>}
            </span>
            <span className="add-row-end">
                {busy ? <Loader /> : hint && <span className={cn(monoHint && "font-mono")}>{hint}</span>}
                {next && !busy && <ChevronRight aria-hidden="true" />}
            </span>
        </CommandItem>
    );
}
