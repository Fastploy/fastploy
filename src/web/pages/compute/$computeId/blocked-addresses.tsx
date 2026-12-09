import { zodResolver } from "@hookform/resolvers/zod";
import { IconTrash } from "@tabler/icons-react";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { securityContracts } from "@/shared/contracts/app/security";
import {
    type BlockedAddressFormModel,
    type BlockedAddressView,
    blockedAddressFormZodModel,
    type TrafficBlockingView,
} from "@/shared/model/traffic-blocking.model";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { LabeledFormField } from "@/web/components/custom/labeled-form-field";
import { Button } from "@/web/components/ui/button";
import { Card, CardContent } from "@/web/components/ui/card";
import { DialogBody } from "@/web/components/ui/dialog";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { usePagedItems } from "@/web/lib/hooks/use-paged-items";
import { Actions } from "@/web/lib/utils/actions.utils";
import { useSecurityChange } from "./security-queries";

const columns =
    "grid min-w-0 flex-1 grid-cols-2 items-center gap-x-4 gap-y-1 md:grid-cols-[minmax(0,1.2fr)_minmax(0,1.4fr)_minmax(0,1fr)]";

export default function BlockedAddresses({ computeId, view }: { computeId: string; view: TrafficBlockingView }) {
    const paged = usePagedItems(view.addresses);
    return (
        <Card>
            <CardContent className="space-y-4">
                {view.viewer.addressBlocked && (
                    <p className="rounded-md bg-warning/12 px-3 py-2 text-copy-13 text-warning">
                        Your own address, {view.viewer.address}, is blocked: you cannot reach this Compute's Apps
                        directly. This dashboard stays reachable.
                    </p>
                )}
                {view.addresses.length === 0 ? (
                    <p className="text-copy-13 text-muted-foreground">
                        No address is blocked. A blocked address cannot reach any website, database or exposed port on
                        these Servers.
                    </p>
                ) : (
                    <div>
                        <ListRowGroup>
                            <ListRow className="hidden py-2 md:flex">
                                <div className={`${columns} text-label-12 text-muted-foreground`}>
                                    <span>Address</span>
                                    <span>Note</span>
                                    <span>Blocked until</span>
                                </div>
                                <span className="w-8 shrink-0" />
                            </ListRow>
                            {paged.items.map((address) => (
                                <BlockedAddressRow key={address.id} computeId={computeId} address={address} />
                            ))}
                        </ListRowGroup>
                        {paged.pager}
                    </div>
                )}
                <p className="text-copy-13 text-muted-foreground">
                    Behind Cloudflare, visitors arrive from Cloudflare's addresses, so Fastploy refuses them on HTTPS by
                    the address Cloudflare reports, ranges included.
                </p>
                <AddBlockedAddressDialog computeId={computeId} viewerAddress={view.viewer.address} />
            </CardContent>
        </Card>
    );
}

function BlockedAddressRow({ computeId, address }: { computeId: string; address: BlockedAddressView }) {
    const { formatDateTime } = useDateFormat();
    const unblock = useSecurityChange(securityContracts.removeBlockedAddress);
    // Unblocking only lets an address back in, and blocking it again is one form away: no confirmation.
    const remove = () => unblock.run({ params: { computeId }, body: { addressId: address.id } }, "Address unblocked");
    return (
        <ListRow>
            <div className={columns}>
                <span className="flex min-w-0 items-center gap-2">
                    <span className="truncate font-mono text-copy-13 text-foreground">{address.address}</span>
                </span>
                <span className="min-w-0 truncate text-copy-13 text-muted-foreground">{address.note || "—"}</span>
                <span className="min-w-0 truncate text-copy-13 text-muted-foreground">
                    {address.expiresAt ? formatDateTime(address.expiresAt) : "Until removed"}
                </span>
            </div>
            <span className="flex w-8 shrink-0 justify-end">
                <Button
                    variant="ghost"
                    size="icon"
                    className="size-8"
                    aria-label={`Unblock ${address.address}`}
                    disabled={unblock.pending}
                    onClick={Actions.handler(remove)}
                >
                    <IconTrash className="size-4" />
                </Button>
            </span>
        </ListRow>
    );
}

const emptyAddress: BlockedAddressFormModel = { address: "", note: "", expiry: "NEVER" };

function AddBlockedAddressDialog({ computeId, viewerAddress }: { computeId: string; viewerAddress: string | null }) {
    const [open, setOpen] = useState(false);
    const form = useForm<BlockedAddressFormModel>({
        resolver: zodResolver(blockedAddressFormZodModel),
        defaultValues: emptyAddress,
    });
    const block = useApiForm(securityContracts.addBlockedAddress, {
        form,
        input: (input) => ({ params: { computeId }, body: input }),
        onSuccess: () => {
            toast.success("Address blocked");
            setOpen(false);
            form.reset(emptyAddress);
        },
    });
    const entered = form.watch("address")?.trim();
    const blocksViewer = !!viewerAddress && entered === viewerAddress;

    return (
        <ActionFormDialog
            open={open}
            onOpenChange={setOpen}
            size="sm"
            form={form}
            mutation={block}
            className="contents"
            trigger={
                <Button size="sm" variant="outline">
                    Block address
                </Button>
            }
            title="Block an address"
            description="Every Server drops it on every port but 80, which only redirects to HTTPS."
        >
            <DialogBody className="space-y-4">
                <InputFormField
                    control={form.control}
                    name="address"
                    label={<>Address or range</>}
                    inputProps={{ placeholder: "203.0.113.7, 198.51.100.0/24 or 2001:db8::/48" }}
                />
                {blocksViewer && (
                    <p className="rounded-md bg-warning/12 px-3 py-2 text-copy-13 text-warning">
                        This is your own address. You would lose access to this Compute's Apps.
                    </p>
                )}
                <LabeledFormField
                    control={form.control}
                    name="expiry"
                    label={<>Blocked for</>}
                    render={({ field }) => (
                        <ChoiceSelect
                            value={field.value}
                            onValueChange={field.onChange}
                            formControl
                            options={[
                                { value: "NEVER", label: "Until removed" },
                                { value: "HOUR", label: "1 hour" },
                                { value: "DAY", label: "1 day" },
                                { value: "WEEK", label: "7 days" },
                                { value: "MONTH", label: "30 days" },
                            ]}
                        />
                    )}
                />
                <InputFormField
                    control={form.control}
                    name="note"
                    label={<>Note</>}
                    inputProps={{ placeholder: "Login attempts from a scanner" }}
                />
            </DialogBody>
            <DialogFormFooter onCancel={() => setOpen(false)} submitLabel="Block address" />
        </ActionFormDialog>
    );
}
