import {
    IconBrandDiscordFilled as DiscordIcon,
    IconPencilFilled as EditIcon,
    IconKeyFilled as KeyIcon,
    IconCirclePlusFilled as PlusIcon,
    IconSendFilled as SendIcon,
    IconBrandSlack as SlackIcon,
    IconTrashFilled as TrashIcon,
    IconWebhook as WebhookIcon,
} from "@tabler/icons-react";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import { type NotificationWebhookViewModel, notificationEventLabels } from "@/shared/model/notification-webhook.model";
import { CopyButton } from "@/web/components/custom/copy-button";
import EmptyState from "@/web/components/custom/empty-state";
import { LearnMore } from "@/web/components/custom/learn-more";
import { useShowAll } from "@/web/components/custom/list-limit";
import { Button } from "@/web/components/ui/button";
import { DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/web/components/ui/dialog";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/web/components/ui/dropdown-menu";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useDialogContext } from "@/web/lib/states/dialog-context";
import { useConfirmDialog, useDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { IntegrationMenu } from "../integrations/integration-card";
import { SetSection } from "../settings-parts";
import { NotificationWebhookDialog, type WebhookEnvironment } from "./notification-webhook-dialog";
import { environmentSummary } from "./notification-webhooks.utils";

/** The Webhooks Fastploy posts Deployment results and Alerts to, and a new one. */
export default function NotificationWebhooks({
    webhooks,
    environments,
}: {
    webhooks: NotificationWebhookViewModel[];
    environments: WebhookEnvironment[];
}) {
    const paged = useShowAll(webhooks, { limit: 5, noun: "webhooks" });
    return (
        <SetSection
            id="webhooks"
            title={
                <>
                    Webhooks
                    {webhooks.length > 0 && <span className="count">{webhooks.length}</span>}
                </>
            }
            description="Get Deployment results and Alerts in Slack, Discord or any HTTPS endpoint."
            wide
        >
            {webhooks.length === 0 ? (
                <EmptyState
                    className="st-cred-empty"
                    icon={WebhookIcon}
                    title="No Webhooks yet"
                    description="Post Deployment results and Alerts to a chat or your own endpoint."
                />
            ) : (
                <div className="list-group">
                    {paged.items.map((webhook) => (
                        <WebhookRow key={webhook.id} webhook={webhook} environments={environments} />
                    ))}
                    {paged.more}
                </div>
            )}
            <div>
                <NotificationWebhookDialog environments={environments}>
                    <Button variant="outline" size="sm">
                        <PlusIcon aria-hidden /> Add Webhook
                    </Button>
                </NotificationWebhookDialog>
            </div>
        </SetSection>
    );
}

/** Slack's and Discord's marks for their hosts; any other endpoint is a Webhook. */
function WebhookMark({ hint }: { hint: string }) {
    const host = hint.split(" ")[0] ?? "";
    const Icon = host.endsWith("slack.com") ? SlackIcon : /discord(app)?\.com$/.test(host) ? DiscordIcon : WebhookIcon;
    return (
        <span className="mark" aria-hidden="true">
            <Icon />
        </span>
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
    const sends = webhook.events.map((event) => notificationEventLabels[event]).join(", ");

    return (
        <div className="row st-wh-row" data-webhook>
            <WebhookMark hint={webhook.hint} />
            <div className="stack-2 grow">
                <span>
                    {webhook.name}
                    <span className="st-hint-url">{webhook.hint}</span>
                </span>
                <span title={`${sends} · ${environmentSummary(webhook.environmentIds, environments)}`}>
                    {sends} · {environmentSummary(webhook.environmentIds, environments)}
                </span>
            </div>
            <div className="row-actions">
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
            </div>
            <NotificationWebhookDialog
                webhook={webhook}
                environments={environments}
                open={editing}
                onOpenChange={setEditing}
            />
        </div>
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
                <div className="copy-field st-secret">
                    <span>{secret}</span>
                    <CopyButton value={secret} label="signing secret" />
                </div>
            </DialogBody>
            <DialogFooter>
                <Button onClick={() => closeDialog(true)}>Close</Button>
            </DialogFooter>
        </>
    );
}
