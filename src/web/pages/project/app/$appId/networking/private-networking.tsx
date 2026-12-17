import type { AppPort } from "@prisma/client";
import {
    IconPencilFilled as EditIcon,
    IconCirclePlusFilled as Plus,
    IconTrashFilled as TrashIcon,
} from "@tabler/icons-react";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { referenceName, referenceVariable } from "@/shared/utils/reference-variable.utils";
import { ResourceNameUtils } from "@/shared/utils/resource-name.utils";
import { CollectionCard } from "@/web/components/custom/collection-card";
import { CopyButton } from "@/web/components/custom/copy-button";
import { DataTableHeader } from "@/web/components/custom/data-table-header";
import { Button } from "@/web/components/ui/button";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Table, TableBody, TableCell, TableRow } from "@/web/components/ui/table";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { FileMark, useFileGuardedSave } from "../managed-by-file";
import { asActionResult } from "../use-app-setting-save";
import DefaultPortEditDialog from "./default-port-edit";

type PrivateNetworkingProps = { app: AppExtendedModel; serviceName?: string };

/**
 * The name other Apps of the Environment reach this App at: its fastploy.yaml service name, or `svc-<appId>`, which
 * `${{name.HOST}}` reads too.
 */
export function PrivateDomain({ app, serviceName }: PrivateNetworkingProps) {
    const domain = serviceName ?? ResourceNameUtils.toPrivateDomain(app.id);
    return (
        <div className="flex min-w-0 items-center justify-between gap-4">
            <div className="stack-2">
                <span className="flex items-center gap-2">
                    Private domain
                    <HelpHint>
                        Apps in this Environment reach it here, or with the reference variable{" "}
                        {referenceVariable(referenceName(app), "HOST")}.
                    </HelpHint>
                </span>
                <span className="truncate font-mono">{domain}</span>
            </div>
            <CopyButton value={domain} label="private domain" />
        </div>
    );
}

/** The App's private domain, then its ports, each with the reference variable other Apps put in their variables. */
export default function PrivateNetworking({
    app,
    serviceName,
    readonly,
}: PrivateNetworkingProps & { readonly: boolean }) {
    const guarded = useFileGuardedSave(app.id);
    const removal = useApiMutation(appContracts.deleteAppPort, { problems: "caller" });
    const openDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const host = referenceVariable(referenceName(app), "HOST");

    const remove = async (port: AppPort) => {
        const confirm = await openDialog({
            title: `Delete port ${port.port}?`,
            description: "Other Apps can no longer reach it after the next deploy.",
            okButton: "Delete port",
        });
        if (confirm)
            await guarded(["appPorts"], () =>
                Toast.fromAction(
                    () => asActionResult(() => removal.mutateAsync({ params: { appId: app.id, portId: port.id } })),
                    "Port deleted",
                ),
            );
    };

    return (
        <>
            <PrivateDomain app={app} serviceName={serviceName} />
            <CollectionCard
                title="Ports"
                titleAccessory={<FileMark fields={["appPorts"]} />}
                description={null}
                empty="No ports yet."
                count={app.appPorts.length}
                action={
                    !readonly && (
                        <DefaultPortEditDialog appId={app.id}>
                            <Button variant="outline" size="sm">
                                <Plus /> Add port
                            </Button>
                        </DefaultPortEditDialog>
                    )
                }
            >
                <Table>
                    <DataTableHeader
                        columns={[
                            { label: "Port", className: "w-[100px]" },
                            { label: "Protocol", className: "w-[100px]" },
                            "Reference variable",
                            ...(readonly ? [] : [{ label: "Actions", srOnly: true, className: "w-[100px]" }]),
                        ]}
                    />
                    <TableBody>
                        {app.appPorts.map((port) => (
                            <TableRow key={port.id}>
                                <TableCell className="font-mono text-copy-13 tabular-nums">{port.port}</TableCell>
                                <TableCell className="text-copy-13 text-muted-foreground">{port.protocol}</TableCell>
                                <TableCell>
                                    <span className="flex min-w-0 items-center gap-1">
                                        <span className="truncate font-mono text-copy-13">{`${host}:${port.port}`}</span>
                                        <CopyButton value={`${host}:${port.port}`} label="reference variable" />
                                    </span>
                                </TableCell>
                                {!readonly && (
                                    <TableCell>
                                        <div className="flex gap-1">
                                            <DefaultPortEditDialog appId={app.id} appPort={port}>
                                                <Button variant="ghost" size="icon" aria-label="Edit port">
                                                    <EditIcon />
                                                </Button>
                                            </DefaultPortEditDialog>
                                            <Button
                                                variant="ghost"
                                                size="icon"
                                                aria-label="Delete port"
                                                onClick={Actions.handler(() => remove(port))}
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
        </>
    );
}
