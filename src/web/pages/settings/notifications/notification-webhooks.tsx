import {
    IconPencil as EditIcon,
    IconKey as KeyIcon,
    IconPlus as Plus,
    IconSend as SendIcon,
    IconTrash as TrashIcon,
} from "@tabler/icons-react";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import { type NotificationWebhookViewModel, notificationEventLabels } from "@/shared/model/notification-webhook.model";
import { CollectionCard } from "@/web/components/custom/collection-card";
import { CopyButton } from "@/web/components/custom/copy-button";
import { DataTableHeader } from "@/web/components/custom/data-table-header";
import { LearnMore } from "@/web/components/custom/learn-more";
import { Button } from "@/web/components/ui/button";
import { DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/web/components/ui/dialog";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/web/components/ui/dropdown-menu";
import { Table, TableBody, TableCell, TableRow } from "@/web/components/ui/table";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useDialogContext } from "@/web/lib/states/dialog-context";
import { useConfirmDialog, useDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { IntegrationMenu } from "../integrations/integration-card";
import { NotificationWebhookDialog, type WebhookEnvironment } from "./notification-webhook-dialog";
import { environmentSummary } from "./notification-webhooks.utils";

export default function NotificationWebhooks({
    webhooks,
    environments,
}: {
    webhooks: NotificationWebhookViewModel[];
    environments: WebhookEnvironment[];
}) {
    return (
        <CollectionCard
            title="Webhooks"
            description="Get Deployment results and Alerts in Slack, Discord or any HTTPS endpoint."
            empty="No Webhooks yet."
            count={webhooks.length}
            action={
                <NotificationWebhookDialog environments={environments}>
                    <Button variant="outline" size="sm">
                        <Plus /> Add Webhook
                    </Button>
                </NotificationWebhookDialog>
            }
        >
            <Table>
                <DataTableHeader columns={["Name", "Sends", "Environments", { label: "Actions", srOnly: true }]} />
                <TableBody>
                    {webhooks.map((webhook) => (
                        <WebhookRow key={webhook.id} webhook={webhook} environments={environments} />
                    ))}
                </TableBody>
            </Table>
        </CollectionCard>
    );
}

function WebhookRow({
    webhook,
    environments,
}: {
    webhook: NotificationWebhookViewModel;
    environments: WebhookEnvironment[];
}) {
    const [editing, setEditing] = useState(false);
    const params = { webhookId: webhook.id };
    const reveal = useApiMutation(appContracts.revealWebhookSigningSecret);
    const sendTest = useApiMutation(appContracts.sendTestNotification, { problems: "caller" });
    const deleteWebhook = useApiMutation(appContracts.deleteNotificationWebhook, { problems: "caller" });
    const openDialog = useDialog((state) => state.openDialog);
    const confirm = useConfirmDialog((state) => state.openConfirmDialog);

    const showSigningSecret = () =>
        reveal.mutate(
            { params },
            {
                onSuccess: Actions.handler(async ({ secret }: { secret: string }) => {
                    await openDialog(<SigningSecretDialog secret={secret} />, { maxWidth: "640px" });
                }),
            },
        );
    const remove = async () => {
        const confirmed = await confirm({
            title: `Delete ${webhook.name}?`,
            description: "Fastploy stops posting to it.",
            okButton: "Delete Webhook",
            destructive: true,
        });
        if (!confirmed) return;
        await Toast.fromMutation(() => deleteWebhook.mutateAsync({ params }), "Webhook deleted");
    };

    return (
        <TableRow>
            <TableCell>
                <p className="text-copy-14">{webhook.name}</p>
                <p className="font-mono text-copy-13 text-muted-foreground">{webhook.hint}</p>
            </TableCell>
            <TableCell className="text-copy-13">
                {webhook.events.map((event) => notificationEventLabels[event]).join(", ")}
            </TableCell>
            <TableCell className="text-copy-13">{environmentSummary(webhook.environmentIds, environments)}</TableCell>
            <TableCell>
                <IntegrationMenu label={webhook.name}>
                    <DropdownMenuItem onSelect={() => setEditing(true)}>
                        <EditIcon /> Edit
                    </DropdownMenuItem>
                    <DropdownMenuItem
                        onSelect={() =>
                            void Toast.fromMutation(() => sendTest.mutateAsync({ params }), "Test message sent")
                        }
                    >
                        <SendIcon /> Send test message
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={showSigningSecret}>
                        <KeyIcon /> Show signing secret
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem tone="destructive" onSelect={() => void remove()}>
                        <TrashIcon /> Delete
                    </DropdownMenuItem>
                </IntegrationMenu>
                <NotificationWebhookDialog
                    webhook={webhook}
                    environments={environments}
                    open={editing}
                    onOpenChange={setEditing}
                />
            </TableCell>
        </TableRow>
    );
}

function SigningSecretDialog({ secret }: { secret: string }) {
    const { closeDialog } = useDialogContext();

    return (
        <>
            <DialogHeader>
                <DialogTitle>Webhook signing secret</DialogTitle>
                <DialogDescription>
                    Check each message's Fastploy-Signature header with it.{" "}
                    <LearnMore href="/docs/notifications#webhooks" />
                </DialogDescription>
            </DialogHeader>
            <DialogBody>
                <div className="flex items-center gap-2 rounded-lg border bg-console p-3">
                    <code className="min-w-0 flex-1 break-all font-mono text-xs leading-relaxed">{secret}</code>
                    <CopyButton value={secret} label="signing secret" />
                </div>
            </DialogBody>
            <DialogFooter>
                <Button onClick={() => closeDialog(true)}>Close</Button>
            </DialogFooter>
        </>
    );
}
