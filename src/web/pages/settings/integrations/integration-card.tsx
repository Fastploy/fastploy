import { IconPencil as EditIcon, IconDots as MoreIcon, IconTrash as TrashIcon } from "@tabler/icons-react";
import type React from "react";
import { Button } from "@/web/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/web/components/ui/card";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { cn } from "@/web/lib/utils/utils";

/**
 * One integration: its mark, name, state and main action, then one row per thing connected through it.
 * Every integration on the page has this shape, however many rows it grows.
 */
export default function IntegrationCard({
    icon,
    title,
    status,
    description,
    actions,
    children,
}: {
    /** The integration's mark, drawn in a 40px tile. */
    icon: React.ReactNode;
    title: string;
    status?: React.ReactNode;
    description: React.ReactNode;
    actions?: React.ReactNode;
    /** `IntegrationRows`, or nothing: the header alone says what the integration is and how to add it. */
    children?: React.ReactNode;
}) {
    return (
        <Card>
            <CardHeader
                // The main action stays top right beside the title, as on every other integration, however long its
                // label; only a phone moves it under the description.
                className={cn("md:flex-nowrap", !children && "pb-6")}
                leading={
                    <div className="flex size-10 items-center justify-center rounded-lg border bg-background [&_svg]:size-5">
                        {icon}
                    </div>
                }
                actions={actions && <div className="flex items-center gap-2">{actions}</div>}
            >
                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                    <CardTitle className="truncate">{title}</CardTitle>
                    {status}
                </div>
                <CardDescription>{description}</CardDescription>
            </CardHeader>
            {children && <CardContent className="border-t p-0">{children}</CardContent>}
        </Card>
    );
}

/** "2 connected" once something is connected, the given label before (nothing without one). */
export function ConnectedCount({ count, emptyLabel }: { count: number; emptyLabel?: string }) {
    if (count === 0 && !emptyLabel) return null;
    return (
        <StatusBadge size="sm" tone={count > 0 ? "success" : "neutral"}>
            {count > 0 ? `${count} connected` : emptyLabel}
        </StatusBadge>
    );
}

export function IntegrationRows({ children }: { children: React.ReactNode }) {
    return <ul className="divide-y divide-border">{children}</ul>;
}

/** A connected account, credential or bucket: what it is, a line of detail, its state and a menu. */
export function IntegrationRow({
    leading,
    title,
    meta,
    status,
    menu,
    children,
}: {
    leading: React.ReactNode;
    title: React.ReactNode;
    meta?: React.ReactNode;
    status?: React.ReactNode;
    menu?: React.ReactNode;
    /** A note under the meta line that wraps instead of being cut off, such as why the row needs attention. */
    children?: React.ReactNode;
}) {
    return (
        <li className="flex min-h-16 items-center gap-3 px-6 py-3">
            {leading}
            {/* On a phone the state goes under the name, which then keeps the row's width. */}
            <div className="flex min-w-0 flex-1 flex-col items-start gap-2 md:flex-row md:items-center md:gap-3">
                <div className="w-full min-w-0 md:flex-1">
                    <p className="truncate text-heading-14">{title}</p>
                    {meta && <p className="truncate text-copy-13 text-muted-foreground">{meta}</p>}
                    {children}
                </div>
                {status}
            </div>
            {menu}
        </li>
    );
}

/** The 32px mark at the start of a row: round for accounts, square for things. */
export function RowMark({ shape = "square", children }: { shape?: "round" | "square"; children: React.ReactNode }) {
    return (
        <span
            aria-hidden="true"
            className={cn(
                "flex size-8 shrink-0 items-center justify-center overflow-hidden border bg-surface-active text-muted-foreground [&_svg]:size-4",
                shape === "round" ? "rounded-full" : "rounded-md",
            )}
        >
            {children}
        </span>
    );
}

/** The "…" menu of a row or an integration, for its rarer actions; destructive ones go last. */
export function IntegrationMenu({ label, children }: { label: string; children: React.ReactNode }) {
    return (
        <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" aria-label={`${label} options`}>
                    <MoreIcon />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
                {children}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

/** The menu of a saved credential or bucket: edit it, or delete it. */
export function EditDeleteMenu({
    label,
    onEdit,
    onDelete,
}: {
    label: string;
    onEdit: () => void;
    onDelete: () => void;
}) {
    return (
        <IntegrationMenu label={label}>
            <DropdownMenuItem onSelect={onEdit}>
                <EditIcon /> Edit
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem tone="destructive" onSelect={onDelete}>
                <TrashIcon /> Delete
            </DropdownMenuItem>
        </IntegrationMenu>
    );
}
