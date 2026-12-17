import {
    IconPencilFilled as EditIcon,
    IconCirclePlusFilled as Plus,
    IconTrashFilled as TrashIcon,
} from "@tabler/icons-react";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { CollectionCard } from "@/web/components/custom/collection-card";
import { CopyButton } from "@/web/components/custom/copy-button";
import { DataTableHeader } from "@/web/components/custom/data-table-header";
import { Button } from "@/web/components/ui/button";
import { Table, TableBody, TableCell, TableRow } from "@/web/components/ui/table";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { useFileGuardedSave } from "../managed-by-file";
import { asActionResult } from "../use-app-setting-save";
import PublicPortEditDialog from "./public-port-edit-dialog";

type PublicPort = AppExtendedModel["publicPorts"][number];
type Address = { url: string; status: string; message: string | null };

/** The addresses one public port answers on: its protocol and public port on each entrance. */
const addressesOf = (publicPort: PublicPort, addresses: Address[]) =>
    addresses.filter(
        ({ url }) =>
            url.startsWith(`${publicPort.protocol.toLowerCase()}://`) && url.endsWith(`:${publicPort.publicPort}`),
    );

/** Each entrance's address of the port, to copy, or why it answers nowhere yet. */
function PublicPortAddresses({ publicPort, addresses }: { publicPort: PublicPort; addresses?: Address[] }) {
    if (!addresses) return null;
    const own = addressesOf(publicPort, addresses);
    if (!own.length)
        return (
            <span className="text-copy-13 text-muted-foreground">
                {publicPort.keepClientAddress
                    ? "Answers once a Replica runs on a Web traffic Server"
                    : "No Server serves web traffic yet"}
            </span>
        );
    return (
        <ul className="space-y-1">
            {own.map(({ url, status, message }) => (
                <li key={url} className="flex min-w-0 items-center gap-1">
                    <span className="min-w-0 break-all font-mono text-copy-13">{url}</span>
                    <CopyButton value={url} label="address" className="-my-1" />
                    {status === "BLOCKED" && message && (
                        <span className="text-copy-13 text-danger" title={message}>
                            Blocked
                        </span>
                    )}
                </li>
            ))}
        </ul>
    );
}

export default function PublicPortsCard({ app, readonly }: { app: AppExtendedModel; readonly: boolean }) {
    const openDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const { data: addresses } = useApiQuery(
        appContracts.listAppPortAddresses,
        { params: { appId: app.id } },
        { enabled: app.publicPorts.length > 0 },
    );
    const guarded = useFileGuardedSave(app.id);
    const removal = useApiMutation(appContracts.deleteAppPublicPort, { problems: "caller" });

    const removePublicPort = async (appPublicPortId: string) => {
        const confirm = await openDialog({
            title: "Remove this TCP/UDP port?",
            description: "It stops being reachable at once.",
            okButton: "Remove port",
        });
        if (confirm) {
            await guarded(["publicPorts"], () =>
                Toast.fromAction(
                    () =>
                        asActionResult(() =>
                            removal.mutateAsync({ params: { appId: app.id, publicPortId: appPublicPortId } }),
                        ),
                    "TCP/UDP port removed",
                ),
            );
        }
    };

    return (
        <CollectionCard
            title="TCP/UDP ports"
            description={null}
            empty="No TCP/UDP ports yet."
            count={app.publicPorts.length}
            action={
                !readonly && (
                    <PublicPortEditDialog appId={app.id}>
                        <Button variant="outline" size="sm">
                            <Plus /> Add TCP/UDP port
                        </Button>
                    </PublicPortEditDialog>
                )
            }
        >
            <Table>
                <DataTableHeader
                    columns={[
                        "App port",
                        "Public port",
                        "Protocol",
                        "Client address",
                        "Address",
                        ...(readonly ? [] : [{ label: "Actions", srOnly: true, className: "w-25" }]),
                    ]}
                />
                <TableBody>
                    {app.publicPorts.map((publicPort) => (
                        <TableRow key={publicPort.id}>
                            <TableCell className="font-mono text-copy-13">{publicPort.port}</TableCell>
                            <TableCell className="font-mono text-copy-13">{publicPort.publicPort}</TableCell>
                            <TableCell className="text-copy-13 text-muted-foreground">{publicPort.protocol}</TableCell>
                            <TableCell className="text-copy-13 text-muted-foreground">
                                {publicPort.keepClientAddress
                                    ? "Kept, Web traffic Servers with a Replica"
                                    : "Every Web traffic Server"}
                            </TableCell>
                            <TableCell>
                                <PublicPortAddresses publicPort={publicPort} addresses={addresses} />
                            </TableCell>
                            {!readonly && (
                                <TableCell>
                                    <div className="flex gap-1">
                                        <PublicPortEditDialog appId={app.id} appPublicPort={publicPort}>
                                            <Button variant="ghost" size="icon" aria-label="Edit TCP/UDP port">
                                                <EditIcon />
                                            </Button>
                                        </PublicPortEditDialog>
                                        <Button
                                            variant="ghost"
                                            size="icon"
                                            aria-label="Remove TCP/UDP port"
                                            onClick={Actions.handler(() => removePublicPort(publicPort.id))}
                                        >
                                            <TrashIcon />
                                        </Button>
                                    </div>
                                </TableCell>
                            )}
                        </TableRow>
                    ))}
                </TableBody>
            </Table>
        </CollectionCard>
    );
}
