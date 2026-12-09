import { zodResolver } from "@hookform/resolvers/zod";
import { type ReactNode, useActionState, useState } from "react";
import { useForm } from "react-hook-form";
import { appContracts } from "@/shared/contracts/app";
import { DEFAULT_JOB_TIMEOUT_MINUTES, type RunCommandModel, runCommandZodModel } from "@/shared/model/app-job.model";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { LabeledFormField } from "@/web/components/custom/labeled-form-field";
import { DialogBody } from "@/web/components/ui/dialog";
import { FormControl } from "@/web/components/ui/form";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Textarea } from "@/web/components/ui/textarea";
import { useApiMutation } from "@/web/lib/api/use-api";
import { saveThrough } from "@/web/lib/api/use-api-form";
import { useFormActionResult } from "@/web/lib/hooks/use-form-action-result";
import { initialFormState } from "@/web/lib/utils/form.utils";

/** Runs a one-off command, such as a seed or a backfill, and hands its run to `onStarted` to follow. */
export default function RunCommandDialog({
    appId,
    onStarted,
    children,
}: {
    appId: string;
    onStarted: (runId: string) => void;
    children: ReactNode;
}) {
    const [open, setOpen] = useState(false);
    const form = useForm<RunCommandModel>({
        resolver: zodResolver(runCommandZodModel),
        defaultValues: { command: "" },
    });
    const run = useApiMutation(appContracts.runCommand, { problems: "caller" });
    const [state, action] = useActionState(
        saveThrough({ mutateAsync: (body: RunCommandModel) => run.mutateAsync({ params: { appId }, body }) }),
        initialFormState,
    );
    useFormActionResult<typeof runCommandZodModel>(state, form, () => {
        setOpen(false);
        if (state.data) onStarted(state.data.runId);
    });

    return (
        <ActionFormDialog
            open={open}
            onOpenChange={(next) => {
                setOpen(next);
                if (next) form.reset({ command: "" });
            }}
            size="md"
            form={form}
            action={action}
            className="contents"
            trigger={children}
            title="Run command"
            description="Runs once with the App's image and variables."
        >
            <DialogBody className="space-y-4">
                <LabeledFormField
                    control={form.control}
                    name="command"
                    label={
                        <>
                            Command
                            <HelpHint label="About the command">
                                Stops after {DEFAULT_JOB_TIMEOUT_MINUTES} minutes. Runs with /bin/sh -c, so the image
                                needs a shell.
                            </HelpHint>
                        </>
                    }
                    labelProps={{ className: "flex items-center gap-2" }}
                    render={({ field }) => (
                        <FormControl>
                            <Textarea rows={3} className="font-mono" placeholder="npm run db:seed" {...field} />
                        </FormControl>
                    )}
                />
                {state.status === "error" && state.message && <p className="text-sm text-danger">{state.message}</p>}
            </DialogBody>
            <DialogFormFooter onCancel={() => setOpen(false)} submitLabel="Run" />
        </ActionFormDialog>
    );
}
