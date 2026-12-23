import { useState } from "react";
import { toast } from "sonner";
import type { OutputOf } from "@/shared/api/client";
import { domainContracts } from "@/shared/contracts/app/domains";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { CloudflareLogo } from "@/web/components/custom/provider-logos";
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
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import { Actions } from "@/web/lib/utils/actions.utils";
import { useCloudflareConnect } from "../settings/integrations/integration-actions";

type Listing = OutputOf<typeof domainContracts.listCloudflareZones>;
type Zone = Listing["zones"][number];

const NOTES: Record<NonNullable<Zone["note"]>, string> = {
    OTHER_ORGANIZATION: "Used by another organization",
    REPLACES_CHALLENGE: "Already has an _acme-challenge record — adding replaces it",
};

/**
 * Add from Cloudflare: every zone of the Organization's Cloudflare accounts, one click each or all at once. Fastploy
 * writes each one's certificate record, which verifies it in seconds. Without a connection it connects Cloudflare and
 * comes back here.
 */
export function AddFromCloudflare({ offer }: { offer: "connect" | "add" }) {
    const { connecting, connect } = useCloudflareConnect("/domains");
    if (offer === "connect")
        return (
            <Button variant="outline" onClick={Actions.handler(connect)} disabled={connecting}>
                <CloudflareLogo alt="" className="h-auto w-4" /> Connect Cloudflare
            </Button>
        );
    return <AddFromCloudflareDialog />;
}

function AddFromCloudflareDialog() {
    const [isOpen, setIsOpen] = useState(false);
    return (
        <Dialog open={isOpen} onOpenChange={setIsOpen}>
            <DialogTrigger asChild>
                <Button variant="outline">
                    <CloudflareLogo alt="" className="h-auto w-4" /> Add from Cloudflare
                </Button>
            </DialogTrigger>
            <DialogContent size="md">
                <DialogHeader>
                    <DialogTitle>Add from Cloudflare</DialogTitle>
                    <DialogDescription>
                        Fastploy adds the records each domain needs, and verifies it in seconds.
                    </DialogDescription>
                </DialogHeader>
                {isOpen && <Zones onDone={() => setIsOpen(false)} />}
            </DialogContent>
        </Dialog>
    );
}

function Zones({ onDone }: { onDone: () => void }) {
    const zones = useApiQuery(domainContracts.listCloudflareZones);
    const add = useApiMutation(domainContracts.addCloudflareZones, {
        onSuccess: ({ added, failed }) => {
            if (added > 0) toast.success(added === 1 ? "Domain added" : `${added} domains added`);
            for (const { name, message } of failed) toast.error(`${name}: ${message}`);
        },
    });
    const adding = new Set(add.isPending ? (add.variables?.body.names ?? []) : []);
    // Add all leaves out what another Organization manages and what would replace someone's record.
    const open = (zones.data?.zones ?? []).filter((zone) => !zone.added && zone.note === null);
    const addNames = (names: string[]) => add.mutate({ body: { names } });
    return (
        <>
            <DialogBody className="space-y-4">
                {zones.data ? (
                    <>
                        {zones.data.refused.map((refused) => (
                            <RefusedConnection key={refused.accounts.join(",")} refused={refused} />
                        ))}
                        <ZoneList zones={zones.data.zones} adding={adding} onAdd={(name) => addNames([name])} />
                    </>
                ) : zones.error ? (
                    <ErrorBlock presentation={presentFailure(zones.error)} onRetry={zones.refetch} />
                ) : (
                    <p role="status" className="text-copy-13 text-muted-foreground">
                        Loading your Cloudflare domains…
                    </p>
                )}
            </DialogBody>
            <DialogFooter>
                <Button variant="outline" onClick={onDone}>
                    Done
                </Button>
                <Button
                    onClick={() => addNames(open.map(({ name }) => name))}
                    disabled={open.length === 0 || add.isPending}
                >
                    Add all{open.length > 0 ? ` (${open.length})` : ""}
                </Button>
            </DialogFooter>
        </>
    );
}

function ZoneList({
    zones,
    adding,
    onAdd,
}: {
    zones: Zone[];
    adding: ReadonlySet<string>;
    onAdd: (name: string) => void;
}) {
    if (zones.length === 0)
        return (
            <p className="text-copy-13 text-muted-foreground">
                Your connected Cloudflare accounts have no active domains.
            </p>
        );
    return (
        <ListRowGroup>
            {zones.map((zone) => (
                <ListRow key={zone.name} className="justify-between">
                    <span className="min-w-0">
                        <span className="block truncate font-mono text-copy-13" title={zone.name}>
                            {zone.name}
                        </span>
                        <span className="block truncate text-copy-13 text-muted-foreground">{zone.account}</span>
                        {zone.note === "REPLACES_CHALLENGE" && (
                            <span className="block text-copy-13 text-warning">{NOTES.REPLACES_CHALLENGE}</span>
                        )}
                    </span>
                    {zone.added ? (
                        <StatusBadge tone="success">Added</StatusBadge>
                    ) : zone.note === "OTHER_ORGANIZATION" ? (
                        <StatusBadge tone="neutral">{NOTES.OTHER_ORGANIZATION}</StatusBadge>
                    ) : (
                        <Button
                            size="sm"
                            variant="outline"
                            onClick={() => onAdd(zone.name)}
                            disabled={adding.has(zone.name)}
                            aria-label={`Add ${zone.name}`}
                        >
                            {adding.has(zone.name) ? "Adding…" : "Add"}
                        </Button>
                    )}
                </ListRow>
            ))}
        </ListRowGroup>
    );
}

/** A connection Cloudflare refused: its zones are missing from the list until it is connected again. */
function RefusedConnection({ refused }: { refused: Listing["refused"][number] }) {
    const { connecting, connect } = useCloudflareConnect("/domains");
    return (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3">
            <p className="min-w-0 text-copy-13">
                <span className="font-medium">{refused.accounts.join(", ")}</span>: {refused.message}
            </p>
            {refused.reconnect && (
                <Button size="sm" variant="outline" onClick={Actions.handler(connect)} disabled={connecting}>
                    Reconnect
                </Button>
            )}
        </div>
    );
}
