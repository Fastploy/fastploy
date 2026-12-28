import {
    IconPencilFilled as EditIcon,
    IconDotsFilled as MoreIcon,
    IconCirclePlusFilled as PlusIcon,
    IconTrashFilled as TrashIcon,
} from "@tabler/icons-react";
import type React from "react";
import { useState } from "react";
import { Button } from "@/web/components/ui/button";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from "@/web/components/ui/dialog";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { cn } from "@/web/lib/utils/utils";
import { SetSection } from "../settings-parts";

/**
 * A service Fastploy acts in for the Organization (the design's `.svc` row): its mark, name and state on one line,
 * then Configure, which opens its accounts in a dialog, or the one action that connects it while nothing is.
 */
export default function IntegrationCard({
    icon,
    title,
    status,
    description,
    actions,
    children,
}: {
    /** The service's mark, drawn in the 36px tile. */
    icon: React.ReactNode;
    title: string;
    /** Its state and what it reaches, such as "● Connected · parcelwise"; the description shows until it has one. */
    status?: React.ReactNode;
    /** What the service does for Fastploy, in one line. */
    description: React.ReactNode;
    /** Connect, or add another account: in the row while nothing is connected, in the dialog after. */
    actions?: React.ReactNode;
    /** `IntegrationRow`s, one per account; with any, the row offers Configure. */
    children?: React.ReactNode;
}) {
    const [open, setOpen] = useState(false);
    return (
        <div className="st-svc" data-service={title}>
            <span className="mark lg" aria-hidden="true">
                {icon}
            </span>
            <div className="stack-2">
                <span>{title}</span>
                <span>{status ?? <span>{description}</span>}</span>
            </div>
            <div className="st-end-actions">
                {children ? (
                    <Dialog open={open} onOpenChange={setOpen}>
                        <DialogTrigger asChild>
                            <Button size="sm" variant="outline" aria-label={`Configure ${title}`}>
                                Configure
                            </Button>
                        </DialogTrigger>
                        <DialogContent size="lg">
                            <DialogHeader leading={<span className="mark">{icon}</span>}>
                                <DialogTitle>{title}</DialogTitle>
                                <DialogDescription>{description}</DialogDescription>
                            </DialogHeader>
                            <DialogBody className="space-y-3">
                                <IntegrationRows>{children}</IntegrationRows>
                            </DialogBody>
                            <DialogFooter>
                                {actions && <div className="mr-auto flex items-center gap-2">{actions}</div>}
                                <Button onClick={() => setOpen(false)}>Done</Button>
                            </DialogFooter>
                        </DialogContent>
                    </Dialog>
                ) : (
                    actions
                )}
            </div>
        </div>
    );
}

/** A service's state as the design writes it: a dot and a word, then what it reaches. */
export function ServiceState({
    tone,
    children,
    facts = [],
}: {
    tone: "ok" | "warn" | "off";
    children: React.ReactNode;
    /** What it reaches, each after a dot: an account, "DNS", "R2". */
    facts?: string[];
}) {
    return (
        <>
            <span className="status">
                <span className={cn("dot", tone !== "off" && tone)} aria-hidden="true" />
                {children}
            </span>
            {facts.map((fact) => (
                <span key={fact} className="inline-flex min-w-0 items-center">
                    <span className="sep-dot" aria-hidden="true" />
                    {fact}
                </span>
            ))}
        </>
    );
}

/**
 * A kind of credential Fastploy keeps for the Organization, as a section of the page: one row each, then a last row
 * that says what one more is for and adds it, so an empty kind takes one quiet line.
 */
export function CredentialSection({
    id,
    title,
    description,
    note,
    addLabel,
    add,
    children,
}: {
    id: string;
    title: string;
    description: string;
    /** What one more would be for, on the last row. */
    note: string;
    /** The Add button's name for a screen reader, such as "Add Git Connection". */
    addLabel: string;
    /** The Add control: a dialog's trigger, or a menu of kinds. */
    add: (button: React.ReactElement) => React.ReactNode;
    /** Its rows; none while there is none. */
    children?: React.ReactNode;
}) {
    return (
        <SetSection id={id} title={title} description={description}>
            <div className="list-group st-creds" data-credentials={title}>
                {children}
                <div className="row st-cred-add">
                    <span className="grow">{note}</span>
                    {add(
                        <Button variant="outline" size="sm" aria-label={addLabel}>
                            <PlusIcon aria-hidden /> Add
                        </Button>,
                    )}
                </div>
            </div>
        </SetSection>
    );
}

/** The rows of a service's accounts or a kind of credential, in one bordered list. */
function IntegrationRows({ children }: { children: React.ReactNode }) {
    return <div className="list-group st-acct-list">{children}</div>;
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
        <div className="row" data-integration-row>
            {leading}
            <div className="grow min-w-0">
                <div className="stack-2">
                    <span className="truncate">{title}</span>
                    {meta && <span className="truncate">{meta}</span>}
                </div>
                {children}
            </div>
            {status && <div className="flex shrink-0 items-center gap-2">{status}</div>}
            {menu && <div className="row-actions">{menu}</div>}
        </div>
    );
}

/** The mark at the start of a row: round for accounts, square for things. */
export function RowMark({ shape = "square", children }: { shape?: "round" | "square"; children: React.ReactNode }) {
    return (
        <span aria-hidden="true" className={shape === "round" ? "st-gh-av" : "mark"}>
            {children}
        </span>
    );
}

/** The "…" menu of a row or an integration, for its rarer actions; destructive ones go last. */
export function IntegrationMenu({ label, children }: { label: string; children: React.ReactNode }) {
    return (
        <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon-sm" aria-label={`${label} options`}>
                    <MoreIcon />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-56">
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
