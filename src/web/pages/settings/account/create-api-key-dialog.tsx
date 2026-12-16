import { zodResolver } from "@hookform/resolvers/zod";
import { IconEye as EyeIcon } from "@tabler/icons-react";
import { useState } from "react";
import { useForm } from "react-hook-form";
import type { z } from "zod";
import { appContracts } from "@/shared/contracts/app";
import { restApiKeyCreateZodModel, restApiKeyRoleChoices } from "@/shared/model/rest-api-key.model";
import { CopyButton } from "@/web/components/custom/copy-button";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { LabeledFormField } from "@/web/components/custom/labeled-form-field";
import { type ChecklistProject, ProjectChecklist } from "@/web/components/custom/project-checklist";
import { SubmitButton } from "@/web/components/custom/submit-button";
import { Button } from "@/web/components/ui/button";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/web/components/ui/dialog";
import { Form, FormControl, FormField, FormItem, FormLabel } from "@/web/components/ui/form";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { Actions } from "@/web/lib/utils/actions.utils";
import { keySummary } from "./api-keys.utils";

export type KeyProject = ChecklistProject;

type NewKey = z.output<typeof restApiKeyCreateZodModel>;

/** What each role lets a key do, under its name (public/docs/api.md). */
const ROLE_REACH: Record<NewKey["role"], string> = {
    FULL: "Everything you can do",
    DEPLOY: "Deploy, roll back, run commands and read",
    READ: "Status, logs and metrics",
};

type Created = { rawApiKey: string; name: string; summary: string; expiresAt: Date | null };

/**
 * A new API key: its name, an optional expiry, its access and the Projects it reaches. Once made, the same dialog
 * shows the key once, to copy, and how CI uses it.
 */
export function CreateApiKeyDialog({
    projects,
    open,
    onOpenChange,
}: {
    projects: KeyProject[];
    open: boolean;
    onOpenChange: (open: boolean) => void;
}) {
    const [created, setCreated] = useState<Created>();
    const change = (next: boolean) => {
        onOpenChange(next);
        if (!next) setCreated(undefined);
    };
    return (
        <Dialog open={open} onOpenChange={change}>
            <DialogContent size="md">
                {created ? (
                    <CreatedKey created={created} onDone={() => change(false)} />
                ) : (
                    <NewKeyForm projects={projects} onCancel={() => change(false)} onCreated={setCreated} />
                )}
            </DialogContent>
        </Dialog>
    );
}

function NewKeyForm({
    projects,
    onCancel,
    onCreated,
}: {
    projects: KeyProject[];
    onCancel: () => void;
    onCreated: (created: Created) => void;
}) {
    const form = useForm<z.input<typeof restApiKeyCreateZodModel>, unknown, NewKey>({
        resolver: zodResolver(restApiKeyCreateZodModel),
        defaultValues: { name: "", expiresAt: null, role: "FULL", projectIds: [] },
    });
    const create = useApiMutation(appContracts.createApiKey, { problems: "caller" });
    const [problem, setProblem] = useState<string>();

    const onSubmit = async (data: NewKey) => {
        setProblem(undefined);
        try {
            const { rawApiKey } = await create.mutateAsync({ body: data });
            onCreated({
                rawApiKey,
                name: data.name,
                expiresAt: data.expiresAt ?? null,
                summary: keySummary({
                    role: data.role,
                    projectIds: data.projectIds,
                    environmentIds: [],
                    source: "SETTINGS",
                } as never),
            });
        } catch (error) {
            setProblem(presentFailure(error).summary);
        }
    };

    return (
        <>
            <DialogHeader>
                <DialogTitle>Create API key</DialogTitle>
            </DialogHeader>
            <Form {...form}>
                <form onSubmit={Actions.handler(form.handleSubmit(onSubmit))} className="contents">
                    <DialogBody className="space-y-4">
                        <InputFormField
                            control={form.control}
                            name="name"
                            label="Name"
                            inputProps={{ placeholder: "GitHub Actions", autoComplete: "off" }}
                        />
                        <InputFormField
                            control={form.control}
                            name="expiresAt"
                            label="Expires (optional)"
                            inputProps={(field) => ({
                                type: "date",
                                // Keys expire at midnight UTC, so the earliest useful date is tomorrow.
                                min: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
                                value:
                                    field.value instanceof Date
                                        ? field.value.toISOString().slice(0, 10)
                                        : (field.value ?? ""),
                            })}
                        />
                        <FormField
                            control={form.control}
                            name="role"
                            render={({ field }) => (
                                <FormItem className="gap-2">
                                    <FormLabel asChild>
                                        <span>Access</span>
                                    </FormLabel>
                                    <div role="radiogroup" aria-label="Access" className="st-access-opts">
                                        {restApiKeyRoleChoices.map(([role, label]) => (
                                            <label key={role} className="st-radio-card">
                                                <FormControl>
                                                    <input
                                                        type="radio"
                                                        className="radio"
                                                        name={field.name}
                                                        value={role}
                                                        checked={field.value === role}
                                                        onChange={() => field.onChange(role)}
                                                    />
                                                </FormControl>
                                                <span className="stack-2">
                                                    <span>{label}</span>
                                                    <span>{ROLE_REACH[role]}</span>
                                                </span>
                                            </label>
                                        ))}
                                    </div>
                                </FormItem>
                            )}
                        />
                        {projects.length > 0 && (
                            <LabeledFormField
                                control={form.control}
                                name="projectIds"
                                label="Projects"
                                description="None selected = all Projects."
                                itemClassName="gap-2"
                                render={({ field }) => (
                                    <div className="st-proj-list">
                                        <ProjectChecklist
                                            projects={projects}
                                            value={field.value ?? []}
                                            onChange={field.onChange}
                                        />
                                    </div>
                                )}
                            />
                        )}
                        {problem && (
                            <p role="alert" className="text-copy-13 text-danger">
                                {problem}
                            </p>
                        )}
                    </DialogBody>
                    <DialogFooter>
                        <Button type="button" variant="ghost" onClick={onCancel}>
                            Cancel
                        </Button>
                        <SubmitButton pending={create.isPending}>Create key</SubmitButton>
                    </DialogFooter>
                </form>
            </Form>
        </>
    );
}

/** The key, once: copy it now, and how CI passes it to the CLI. */
function CreatedKey({ created, onDone }: { created: Created; onDone: () => void }) {
    const { formatDate } = useDateFormat();
    return (
        <>
            <DialogHeader>
                <DialogTitle>{created.name}</DialogTitle>
                <DialogDescription>
                    {created.summary}
                    {created.expiresAt ? ` · Expires ${formatDate(created.expiresAt)}` : ""}
                </DialogDescription>
            </DialogHeader>
            <DialogBody className="space-y-4">
                <div className="st-once">
                    <p className="st-once-note">
                        <EyeIcon aria-hidden className="size-3.5" />
                        Copy it now. You won't see it again.
                    </p>
                    <div className="copy-field">
                        <span>{created.rawApiKey}</span>
                        <CopyButton value={created.rawApiKey} label="API key" />
                    </div>
                </div>
                <div className="grid gap-2">
                    <span className="text-label-13">Use it in CI</span>
                    <div className="code">FASTPLOY_TOKEN={created.rawApiKey.slice(0, 8)}… fastploy deploy</div>
                </div>
            </DialogBody>
            <DialogFooter>
                <Button onClick={onDone}>Done</Button>
            </DialogFooter>
        </>
    );
}
