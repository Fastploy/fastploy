import { zodResolver } from "@hookform/resolvers/zod";
import type { AppCronJob } from "@prisma/client";
import { type ReactNode, useActionState, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import { type CronJobEditModel, cronJobEditZodModel, DEFAULT_JOB_TIMEOUT_MINUTES } from "@/shared/model/app-job.model";
import type { ServerActionResult } from "@/shared/model/server-action-error-return.model";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { LabeledFormField } from "@/web/components/custom/labeled-form-field";
import { NumberFormField } from "@/web/components/custom/number-form-field";
import { SwitchFormField } from "@/web/components/custom/switch-form-field";
import { DialogBody } from "@/web/components/ui/dialog";
import { FormControl } from "@/web/components/ui/form";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Textarea } from "@/web/components/ui/textarea";
import { useApiMutation } from "@/web/lib/api/use-api";
import { saveThrough } from "@/web/lib/api/use-api-form";
import { useFormActionResult } from "@/web/lib/hooks/use-form-action-result";
import { initialFormState } from "@/web/lib/utils/form.utils";
import { useFileGuardedSave } from "../managed-by-file";
import { ScheduleFormField } from "../volumes/schedule-field";

const newJob: CronJobEditModel = {
    name: "",
    schedule: "0 3 * * *",
    command: "",
    enabled: true,
    timeoutMinutes: DEFAULT_JOB_TIMEOUT_MINUTES,
};

/** Adds a Cron job, or edits one. Saving applies it to the Compute at once; no deploy needed. */
export default function CronJobEditDialog({
    appId,
    cronJob,
    children,
}: {
    appId: string;
    cronJob?: AppCronJob;
    children: ReactNode;
}) {
    const [open, setOpen] = useState(false);
    const form = useForm<CronJobEditModel>({
        resolver: zodResolver(cronJobEditZodModel),
        defaultValues: cronJob ?? newJob,
    });
    const guarded = useFileGuardedSave(appId);
    const save = useApiMutation(appContracts.saveCronJob, { problems: "caller" });
    const saveJob = saveThrough({
        mutateAsync: (values: CronJobEditModel) =>
            save.mutateAsync({ params: { appId }, body: { ...values, id: cronJob?.id } }),
    });
    const [state, action] = useActionState(
        (current: ServerActionResult<unknown, unknown>, values: CronJobEditModel) =>
            guarded(["cronJobs"], () => saveJob(current, values)),
        initialFormState,
    );
    useFormActionResult<typeof cronJobEditZodModel>(state, form, () => {
        toast.success("Cron job saved");
        setOpen(false);
    });

    return (
        <ActionFormDialog
            open={open}
            onOpenChange={(next) => {
                setOpen(next);
                if (next) form.reset(cronJob ?? newJob);
            }}
            size="md"
            form={form}
            action={action}
            className="contents"
            trigger={children}
            title={cronJob ? "Edit cron job" : "Add cron job"}
            description="Runs with the App's image and variables."
        >
            <DialogBody className="space-y-4">
                <InputFormField
                    control={form.control}
                    name="name"
                    label="Name"
                    inputProps={{ placeholder: "Nightly cleanup" }}
                />
                <ScheduleFormField control={form.control} name="schedule" label="Schedule" />
                <LabeledFormField
                    control={form.control}
                    name="command"
                    label={
                        <>
                            Command
                            <HelpHint label="About the command">
                                Runs with /bin/sh -c, so && and $VARIABLES work. The image needs a shell.
                            </HelpHint>
                        </>
                    }
                    labelProps={{ className: "flex items-center gap-2" }}
                    render={({ field }) => (
                        <FormControl>
                            <Textarea rows={3} className="font-mono" placeholder="node scripts/cleanup.js" {...field} />
                        </FormControl>
                    )}
                />
                <NumberFormField
                    control={form.control}
                    name="timeoutMinutes"
                    label={
                        <>
                            Time limit in minutes
                            <HelpHint label="About the time limit">A run that takes longer stops and fails.</HelpHint>
                        </>
                    }
                    labelProps={{ className: "flex items-center gap-2" }}
                    min={1}
                    max={24 * 60}
                />
                <SwitchFormField control={form.control} name="enabled" label="Run on schedule" />
                {state.status === "error" && state.message && <p className="text-sm text-danger">{state.message}</p>}
            </DialogBody>
            <DialogFormFooter onCancel={() => setOpen(false)} />
        </ActionFormDialog>
    );
}
