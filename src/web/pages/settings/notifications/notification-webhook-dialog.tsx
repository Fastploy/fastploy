import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import {
    type NotificationWebhookInputModel,
    type NotificationWebhookViewModel,
    notificationEventLabels,
    notificationEvents,
    notificationWebhookInputZodModel,
} from "@/shared/model/notification-webhook.model";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { LabeledFormField } from "@/web/components/custom/labeled-form-field";
import { type ChecklistProject, ProjectChecklist } from "@/web/components/custom/project-checklist";
import { DialogBody } from "@/web/components/ui/dialog";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { useOpenState } from "@/web/lib/hooks/use-open-state";

/** An Environment to choose, named with its Project. */
export type WebhookEnvironment = ChecklistProject;

const eventChoices = notificationEvents.map((event) => ({ id: event, name: notificationEventLabels[event] }));

function toValues(webhook?: NotificationWebhookViewModel): NotificationWebhookInputModel {
    return webhook
        ? {
              id: webhook.id,
              name: webhook.name,
              url: "",
              events: webhook.events,
              environmentIds: webhook.environmentIds,
          }
        : { name: "", url: "", events: [...notificationEvents], environmentIds: [] };
}

export function NotificationWebhookDialog({
    children,
    webhook,
    environments,
    ...props
}: {
    /** The button that opens it; omit it and control `open` to open it from a menu. */
    children?: React.ReactNode;
    webhook?: NotificationWebhookViewModel;
    environments: WebhookEnvironment[];
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
}) {
    const [open, setOpen] = useOpenState(props.open, props.onOpenChange);
    const form = useForm<NotificationWebhookInputModel>({
        resolver: zodResolver(notificationWebhookInputZodModel),
        // The saved Webhook; the form follows it once the list is read again after a save.
        values: toValues(webhook),
    });
    const save = useApiForm(appContracts.saveNotificationWebhook, {
        form,
        input: (values) => ({ body: values }),
        onSuccess: () => {
            toast.success("Webhook saved");
            form.reset();
            setOpen(false);
        },
    });

    return (
        <ActionFormDialog
            open={open}
            onOpenChange={setOpen}
            size="md"
            form={form}
            mutation={save}
            className="contents"
            trigger={children}
            title={webhook ? "Edit Webhook" : "Add Webhook"}
            description="Paste the webhook URL from Slack, Discord or your app."
        >
            <DialogBody className="space-y-6">
                <InputFormField
                    control={form.control}
                    name="name"
                    label="Name"
                    inputProps={{ placeholder: "Production alerts" }}
                />
                <InputFormField
                    control={form.control}
                    name="url"
                    label="Webhook URL"
                    description={webhook && "Leave empty to keep the saved URL."}
                    inputProps={{
                        type: "url",
                        inputMode: "url",
                        autoComplete: "off",
                        spellCheck: false,
                        placeholder: webhook ? `Saved: ${webhook.hint}` : "https://hooks.slack.com/services/…",
                    }}
                />
                <LabeledFormField
                    control={form.control}
                    name="events"
                    label="Sends"
                    render={({ field }) => (
                        <ProjectChecklist projects={eventChoices} value={field.value} onChange={field.onChange} />
                    )}
                />
                {environments.length > 0 && (
                    <LabeledFormField
                        control={form.control}
                        name="environmentIds"
                        label="Environments"
                        description="None selected = all Environments. Alerts always send."
                        render={({ field }) => (
                            <ProjectChecklist projects={environments} value={field.value} onChange={field.onChange} />
                        )}
                    />
                )}
            </DialogBody>
            <DialogFormFooter onCancel={() => setOpen(false)} submitLabel={webhook ? "Save changes" : "Add Webhook"} />
        </ActionFormDialog>
    );
}
