import { zodResolver } from "@hookform/resolvers/zod";
import { IconAlertTriangleFilled, IconTrashFilled } from "@tabler/icons-react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { securityContracts } from "@/shared/contracts/app/security";
import {
    type BlockedAddressFormModel,
    type BlockedAddressView,
    blockedAddressFormZodModel,
    MAX_BLOCKED_ADDRESSES,
    type TrafficBlockingView,
} from "@/shared/model/traffic-blocking.model";
import { useShowAll } from "@/web/components/custom/list-limit";
import { Button } from "@/web/components/ui/button";
import { Input } from "@/web/components/ui/input";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { Actions } from "@/web/lib/utils/actions.utils";
import { cn } from "@/web/lib/utils/utils";
import { SecuritySubHead } from "./security-layout";
import { useSecurityChange } from "./security-queries";

export default function BlockedAddresses({ computeId, view }: { computeId: string; view: TrafficBlockingView }) {
    const paged = useShowAll(view.addresses, { limit: 5, noun: "addresses" });
    return (
        <>
            <SecuritySubHead
                title="Blocked addresses"
                count={`${view.addresses.length} of ${MAX_BLOCKED_ADDRESSES}`}
                help="Every Server drops a blocked address on every port but 80, which only redirects to HTTPS. Behind Cloudflare, visitors arrive from Cloudflare's addresses, so Fastploy refuses them on HTTPS by the address Cloudflare reports, ranges included."
            />
            <BlockAddressForm computeId={computeId} viewerAddress={view.viewer.address} />
            {view.viewer.addressBlocked && (
                <p className="cp-warn-line">
                    <IconAlertTriangleFilled className="text-warn-text" aria-hidden="true" />
                    Your own address, {view.viewer.address}, is blocked: you cannot reach this Compute's Apps directly.
                    This dashboard stays reachable.
                </p>
            )}
            <div className={cn("list-group cp-addr-list", view.lockdownOff && "cp-is-off")}>
                {view.addresses.length === 0 ? (
                    <p className="cp-empty-line">
                        No address is blocked. A blocked address cannot reach any website, database or exposed port on
                        these Servers.
                    </p>
                ) : (
                    paged.items.map((address) => (
                        <BlockedAddressRow key={address.id} computeId={computeId} address={address} />
                    ))
                )}
                {paged.more}
            </div>
        </>
    );
}

function BlockedAddressRow({ computeId, address }: { computeId: string; address: BlockedAddressView }) {
    const { formatDateTime } = useDateFormat();
    const unblock = useSecurityChange(securityContracts.removeBlockedAddress);
    // Unblocking only lets an address back in, and blocking it again is one form away: no confirmation.
    const remove = () => unblock.run({ params: { computeId }, body: { addressId: address.id } }, "Address unblocked");
    return (
        <div className="row cp-addr-row">
            <span className="mono">{address.address}</span>
            <span className="cp-note">{address.note || "—"}</span>
            <span className="cp-exp">
                {address.expiresAt ? `Until ${formatDateTime(address.expiresAt)}` : "Until removed"}
            </span>
            <span className="row-actions">
                <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Unblock ${address.address}`}
                    disabled={unblock.pending}
                    onClick={Actions.handler(remove)}
                >
                    <IconTrashFilled />
                </Button>
            </span>
        </div>
    );
}

const emptyAddress: BlockedAddressFormModel = { address: "", note: "", expiry: "NEVER" };

const expiryOptions: { value: BlockedAddressFormModel["expiry"]; label: string }[] = [
    { value: "NEVER", label: "Until removed" },
    { value: "HOUR", label: "1 hour" },
    { value: "DAY", label: "1 day" },
    { value: "WEEK", label: "7 days" },
    { value: "MONTH", label: "30 days" },
];

/** Blocks an address or range in one line: the address, a note, how long, and Block. */
function BlockAddressForm({ computeId, viewerAddress }: { computeId: string; viewerAddress: string | null }) {
    const form = useForm<BlockedAddressFormModel>({
        resolver: zodResolver(blockedAddressFormZodModel),
        defaultValues: emptyAddress,
    });
    const block = useApiForm(securityContracts.addBlockedAddress, {
        form,
        input: (input) => ({ params: { computeId }, body: input }),
        onSuccess: () => {
            toast.success("Address blocked");
            form.reset(emptyAddress);
        },
    });
    const entered = form.watch("address")?.trim();
    const blocksViewer = !!viewerAddress && entered === viewerAddress;
    const error =
        form.formState.errors.address?.message ?? form.formState.errors.note?.message ?? block.problem?.summary;
    return (
        <form className="cp-addr-form" autoComplete="off" onSubmit={Actions.handler(block.submit)}>
            <Input
                {...form.register("address")}
                className="mono"
                aria-label="Address or range"
                placeholder="Address or range"
                spellCheck={false}
            />
            <Input {...form.register("note")} aria-label="Note" placeholder="Note" />
            <SegmentedControl
                aria-label="Blocked for"
                value={form.watch("expiry")}
                onValueChange={(value) =>
                    form.setValue("expiry", expiryOptions.find((option) => option.value === value)?.value ?? "NEVER")
                }
            >
                {expiryOptions.map((option) => (
                    <SegmentedControlItem key={option.value} value={option.value}>
                        {option.label}
                    </SegmentedControlItem>
                ))}
            </SegmentedControl>
            <Button size="sm" type="submit" disabled={!entered || block.isPending}>
                Block
            </Button>
            {blocksViewer && (
                <p className="cp-warn-line">
                    <IconAlertTriangleFilled className="text-warn-text" aria-hidden="true" />
                    This is your own address. You would lose access to this Compute's Apps.
                </p>
            )}
            {error && <p className="cp-field-err">{error}</p>}
        </form>
    );
}
