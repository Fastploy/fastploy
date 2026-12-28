import { zodResolver } from "@hookform/resolvers/zod";
import type { AppVolume } from "@prisma/client";
import { IconChevronDown as ChevronDown } from "@tabler/icons-react";
import { useActionState, useEffect, useMemo, useState } from "react";
import { type UseFormReturn, useForm } from "react-hook-form";
import { toast } from "sonner";
import type { z } from "zod";
import { backupsContracts, type StorageChoice } from "@/shared/contracts/app/backups";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import {
    type BackupPolicyEditModel,
    backupPolicyEditModel,
    DATABASE_BACKUP_APP_TYPES,
} from "@/shared/model/backup-policy-edit.model";
import type { ServerActionResult } from "@/shared/model/server-action-error-return.model";
import type { BackupScheduleModel } from "@/shared/model/volume-backup-extended.model";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { NumberFormField } from "@/web/components/custom/number-form-field";
import SelectFormField from "@/web/components/custom/select-form-field";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/web/components/ui/collapsible";
import { DialogBody } from "@/web/components/ui/dialog";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Link } from "@/web/components/ui/link";
import { saveThrough, useApiForm } from "@/web/lib/api/use-api-form";
import { useFormActionResult } from "@/web/lib/hooks/use-form-action-result";
import { initialFormState } from "@/web/lib/utils/form.utils";
import { BACKUP_KIND_LABELS } from "@/web/pages/backups/backup-view.utils";
import { useFileGuardedSave } from "../managed-by-file";
import { ScheduleFormField } from "./schedule-field";
import { getVolumeBackupDefaultValues } from "./volume-backup-default-values.utils";

const gfsFields = [
    ["keepHourly", "Hourly backups", 8_760],
    ["keepDaily", "Daily backups", 3_650],
    ["keepWeekly", "Weekly backups", 520],
    ["keepMonthly", "Monthly backups", 120],
    ["keepYearly", "Yearly backups", 20],
] as const;

/** Open while `open` says so when the caller controls it, or while the dialog keeps itself open. */
function useOpenState(open?: boolean, onOpenChange?: (open: boolean) => void) {
    const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
    const setOpen = (value: boolean) => {
        setUncontrolledOpen(value);
        onOpenChange?.(value);
    };
    return [open ?? uncontrolledOpen, setOpen] as const;
}

type ScheduleForm = UseFormReturn<
    z.input<typeof backupPolicyEditModel>,
    unknown,
    z.output<typeof backupPolicyEditModel>
>;

/** Saves the schedule through the API behind the fastploy.yaml guard, and closes the dialog once it is saved. */
function useScheduleSave(appId: string, form: ScheduleForm, onSaved: () => void) {
    const guarded = useFileGuardedSave(appId);
    const save = useApiForm(backupsContracts.saveBackupPolicy, {
        form,
        input: (values) => ({ params: { appId }, body: values }),
    });
    const result = useActionState(
        // fastploy.yaml's backup key sets a database's schedule, never a Volume's.
        (state: ServerActionResult<unknown, unknown>, payload: BackupPolicyEditModel) =>
            guarded(payload.kind === "VOLUME" ? [] : ["backupPolicy"], () => saveThrough(save)(state, payload)),
        initialFormState,
    );
    useFormActionResult<typeof backupPolicyEditModel>(result[0], form, () => {
        toast.success("Backup schedule saved");
        onSaved();
    });
    return result;
}

export default function VolumeBackupEditDialog({
    children,
    backupPolicy,
    storageConnections,
    volumes,
    app,
    open,
    onOpenChange,
    isAdmin = false,
}: {
    /** Trigger. Omit it and pass `open` to open the dialog from elsewhere. */
    children?: React.ReactNode;
    backupPolicy?: BackupScheduleModel;
    storageConnections: StorageChoice[];
    volumes: AppVolume[];
    app: AppExtendedModel;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    /** Only admins can add storage, so only they get a link to Integrations. */
    isAdmin?: boolean;
}) {
    const [isOpen, setIsOpen] = useOpenState(open, onOpenChange);
    const databaseApp = DATABASE_BACKUP_APP_TYPES.includes(app.appType);
    const defaultValues = useMemo(
        () =>
            getVolumeBackupDefaultValues({
                appId: app.id,
                databaseApp,
                storageConnections,
                backupPolicy,
                volumes,
            }),
        [app.id, backupPolicy, databaseApp, storageConnections, volumes],
    );
    const form = useForm<z.input<typeof backupPolicyEditModel>, unknown, z.output<typeof backupPolicyEditModel>>({
        resolver: zodResolver(backupPolicyEditModel),
        defaultValues,
    });
    const kind = form.watch("kind");
    const retentionMode = form.watch("retentionMode");
    const [state, formAction] = useScheduleSave(app.id, form, () => setIsOpen(false));

    useEffect(() => form.reset(defaultValues), [defaultValues, form]);

    return (
        <ActionFormDialog
            open={isOpen}
            onOpenChange={setIsOpen}
            size="sm"
            form={form}
            action={formAction}
            className="contents"
            trigger={children}
            title={backupPolicy ? "Edit backup schedule" : "Add backup schedule"}
        >
            <DialogBody className="space-y-4">
                <BackupSourceFields
                    form={form}
                    kinds={getBackupKindChoices(app, databaseApp)}
                    kind={kind}
                    volumes={volumes}
                />
                <SelectFormField
                    form={form}
                    name="storageConnectionId"
                    label="Storage Connection"
                    disabled={Boolean(backupPolicy)}
                    formDescription={
                        <StorageConnectionHint
                            existing={Boolean(backupPolicy)}
                            empty={storageConnections.length === 0}
                            isAdmin={isAdmin}
                        />
                    }
                    values={storageConnections.map((target) => [target.id, target.name])}
                />
                <ScheduleFormField control={form.control} name="schedule" label="Schedule" />
                {kind === "POSTGRES_PHYSICAL" && (
                    <SelectFormField
                        form={form}
                        name="walUpload"
                        label="Copy changes"
                        formDescription="Losing a Server loses at most the writes since the last copy. Every 5 seconds sends about 12 times the requests, which most storage charges for."
                        values={[
                            ["EVERY_MINUTE", "Every minute"],
                            ["EVERY_5_SECONDS", "Every 5 seconds"],
                        ]}
                    />
                )}
                <AdvancedFields form={form} database={databaseBackupKinds.has(kind)} retentionMode={retentionMode} />
                {state.message && <p className="text-danger text-sm">{state.message}</p>}
            </DialogBody>
            <DialogFormFooter onCancel={() => setIsOpen(false)} />
        </ActionFormDialog>
    );
}

type BackupForm = UseFormReturn<z.input<typeof backupPolicyEditModel>, unknown, z.output<typeof backupPolicyEditModel>>;
const databaseBackupKinds = new Set(["DATABASE_LOGICAL", "POSTGRES_PHYSICAL"]);
const advancedFieldNames = [
    "maxAttempts",
    "verificationMode",
    "verificationSchedule",
    "retentionMode",
    "retentionCount",
    "retentionDays",
    "keepHourly",
    "keepDaily",
    "keepWeekly",
    "keepMonthly",
    "keepYearly",
] as const;

/** What to back up: a name, the backup type and, for Volume backups, the Volume. */
function BackupSourceFields({
    form,
    kinds,
    kind,
    volumes,
}: {
    form: BackupForm;
    kinds: [string, string][];
    kind: string;
    volumes: AppVolume[];
}) {
    return (
        <>
            <InputFormField
                control={form.control}
                name="name"
                label={<>Name</>}
                inputProps={{ placeholder: "Nightly database" }}
            />
            <SelectFormField
                form={form}
                name="kind"
                label="Backup type"
                values={kinds}
                formDescription={
                    kind === "POSTGRES_PHYSICAL" ? "Restores to any second it keeps, not only to a Backup." : undefined
                }
            />
            {kind === "VOLUME" && (
                <SelectFormField
                    form={form}
                    name="volumeId"
                    label="Volume"
                    values={volumes.map((volume) => [volume.id, volume.containerMountPath])}
                />
            )}
        </>
    );
}

function StorageConnectionHint({ existing, empty, isAdmin }: { existing: boolean; empty: boolean; isAdmin: boolean }) {
    if (existing) return <>To use another, add a new backup schedule.</>;
    if (!isAdmin) return empty ? <>Ask an admin to add storage.</> : null;
    return (
        <Link className="text-foreground underline underline-offset-2" href="/settings/integrations">
            {empty ? "Add storage in Integrations" : "Manage in Integrations"}
        </Link>
    );
}

/** Attempts, test restores and retention, folded away; open while one of them has an error. */
function AdvancedFields({
    form,
    database,
    retentionMode,
}: {
    form: BackupForm;
    database: boolean;
    retentionMode: z.input<typeof backupPolicyEditModel>["retentionMode"];
}) {
    const [open, setOpen] = useState(false);
    const errors = form.formState.errors;
    const failing = advancedFieldNames.some((name) => errors[name]);
    return (
        <Collapsible open={open || failing} onOpenChange={setOpen} className="group/advanced space-y-4">
            <CollapsibleTrigger className="flex items-center gap-1 rounded-sm text-label-13 text-muted-foreground outline-none hover:text-foreground focus-visible:focus-ring">
                Advanced
                <ChevronDown
                    aria-hidden="true"
                    className="size-4 transition-transform duration-fast group-data-[state=open]/advanced:rotate-180"
                />
            </CollapsibleTrigger>
            <CollapsibleContent className="space-y-4">
                {database && <AttemptsField form={form} />}
                <TestRestoreFields form={form} />
                <BackupRetentionFields form={form} retentionMode={retentionMode} />
            </CollapsibleContent>
        </Collapsible>
    );
}

/** How often a database Backup is tried before it fails. */
function AttemptsField({ form }: { form: BackupForm }) {
    return (
        <NumberFormField
            control={form.control}
            name="maxAttempts"
            label={
                <>
                    Attempts
                    <HelpHint label="About attempts">Includes the first attempt.</HelpHint>
                </>
            }
            labelProps={{ className: "flex items-center gap-2" }}
            min={1}
            max={10}
        />
    );
}

/** When the schedule's Backups are restored into a throwaway copy to prove they restore. */
function TestRestoreFields({ form }: { form: BackupForm }) {
    const verificationMode = form.watch("verificationMode");
    return (
        <>
            <SelectFormField
                form={form}
                name="verificationMode"
                label="Test restore"
                values={[
                    ["AFTER_BACKUP", "After every backup"],
                    ["SCHEDULED", "On its own schedule"],
                    ["MANUAL", "Manual only"],
                ]}
            />
            {verificationMode === "SCHEDULED" && (
                <ScheduleFormField control={form.control} name="verificationSchedule" label="Test restore schedule" />
            )}
        </>
    );
}

function BackupRetentionFields({
    form,
    retentionMode,
}: {
    form: BackupForm;
    retentionMode: z.input<typeof backupPolicyEditModel>["retentionMode"];
}) {
    return (
        <>
            <SelectFormField
                form={form}
                name="retentionMode"
                label="Retention"
                values={[
                    ["COUNT", "Number of backups"],
                    ["TIME", "Time period"],
                    ["GFS", "Long-term history"],
                ]}
            />
            {retentionMode === "COUNT" && (
                <NumberFormField control={form.control} name="retentionCount" label={<>Backups to keep</>} min={1} />
            )}
            {retentionMode === "TIME" && (
                <NumberFormField
                    control={form.control}
                    name="retentionDays"
                    label={<>Days to keep backups</>}
                    min={1}
                />
            )}
            {retentionMode === "GFS" && (
                <div className="grid items-start gap-4 md:grid-cols-2">
                    {gfsFields.map(([name, label, max]) => (
                        <NumberFormField
                            key={name}
                            control={form.control}
                            name={name}
                            label={label}
                            min={0}
                            max={max}
                        />
                    ))}
                </div>
            )}
        </>
    );
}
function getBackupKindChoices(
    app: Pick<AppExtendedModel, "appType" | "containerImageSource">,
    databaseBackups: boolean,
): [string, string][] {
    const choices: [string, string][] = [];
    if (databaseBackups) choices.push(["DATABASE_LOGICAL", BACKUP_KIND_LABELS.DATABASE_LOGICAL]);
    if (
        databaseBackups &&
        app.appType === "POSTGRES" &&
        /(?:^|:)1[789](?:-|\.|@|$)/.test(app.containerImageSource ?? "postgres:18")
    ) {
        choices.push(["POSTGRES_PHYSICAL", BACKUP_KIND_LABELS.POSTGRES_PHYSICAL]);
    }
    choices.push(["VOLUME", BACKUP_KIND_LABELS.VOLUME]);
    return choices;
}
