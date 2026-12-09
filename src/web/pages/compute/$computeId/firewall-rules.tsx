import { zodResolver } from "@hookform/resolvers/zod";
import { IconLock, IconTrash } from "@tabler/icons-react";
import { useState } from "react";
import { type UseFormReturn, useForm } from "react-hook-form";
import { toast } from "sonner";
import { securityContracts } from "@/shared/contracts/app/security";
import { formatRelativeTime } from "@/shared/format/date";
import {
    type ComputeLockdownView,
    type FirewallRuleFormModel,
    type FirewallRuleView,
    firewallRuleFormZodModel,
    parsePorts,
    SENSITIVE_PORTS,
} from "@/shared/model/compute-lockdown.model";
import type { ComputeSecurityView } from "@/shared/model/server-security.model";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { LabeledFormField } from "@/web/components/custom/labeled-form-field";
import { Button } from "@/web/components/ui/button";
import { Card, CardContent } from "@/web/components/ui/card";
import { DialogBody } from "@/web/components/ui/dialog";
import { FormControl } from "@/web/components/ui/form";
import { Input } from "@/web/components/ui/input";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { useApiContext } from "@/web/lib/api/api-provider";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { usePagedItems } from "@/web/lib/hooks/use-paged-items";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { sshRuleNote } from "./security-overview.utils";
import { useSecurityChange } from "./security-queries";

const EVERY_SERVER = "every";

const columns =
    "grid min-w-0 flex-1 grid-cols-2 items-center gap-x-4 gap-y-1 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)]";

export default function FirewallRules({
    computeId,
    view,
    reported,
}: {
    computeId: string;
    view: ComputeLockdownView;
    /** The Servers' security reports, which say whether SSH answers behind a rule for port 22. */
    reported: ComputeSecurityView["servers"];
}) {
    const paged = usePagedItems(view.rules);
    return (
        <Card>
            <CardContent className="space-y-4">
                {view.lockdown === "OFF" && (
                    <p className="text-copy-13 text-warning">Lockdown is off, so these rules do nothing.</p>
                )}
                <div>
                    <ListRowGroup>
                        <ListRow className="hidden py-2 md:flex">
                            <div className={`${columns} text-label-12 text-muted-foreground`}>
                                <span>Rule</span>
                                <span>Port</span>
                                <span>Allowed from</span>
                                <span>Applies to</span>
                            </div>
                            <span className="w-8 shrink-0" />
                        </ListRow>
                        {paged.items.map((rule) => (
                            <FirewallRuleRow
                                key={rule.id}
                                computeId={computeId}
                                rule={rule}
                                note={sshRuleNote(rule, reported)}
                            />
                        ))}
                    </ListRowGroup>
                    {paged.pager}
                </div>
                <AddFirewallRuleDialog computeId={computeId} serverOptions={view.serverOptions} />
            </CardContent>
        </Card>
    );
}

function FirewallRuleRow({
    computeId,
    rule,
    note,
}: {
    computeId: string;
    rule: FirewallRuleView;
    /** What actually answers behind the rule, when the reports say. */
    note: string | undefined;
}) {
    const { formatDateTime } = useDateFormat();
    const confirm = useConfirmDialog((state) => state.openConfirmDialog);
    const removeRule = useSecurityChange(securityContracts.removeFirewallRule);
    const remove = async () => {
        const confirmed = await confirm({
            title: "Remove this rule?",
            description: `Port ${rule.ports} (${rule.protocols}) closes on ${rule.serverName ?? "every Server"}.`,
            okButton: "Remove rule",
            destructive: true,
        });
        if (!confirmed) return;
        await removeRule.run({ params: { computeId }, body: { ruleId: rule.id } }, "Firewall rule removed");
    };
    return (
        <ListRow>
            <div className={columns}>
                <span className="min-w-0 space-y-1">
                    <span className="flex min-w-0 items-center gap-2 text-copy-14 text-foreground">
                        {rule.locked && (
                            <IconLock aria-label="Locked" className="size-3.5 shrink-0 text-muted-foreground" />
                        )}
                        <span className="truncate">{rule.label}</span>
                    </span>
                    {rule.expiresAt && (
                        <span className="block text-copy-13 text-warning" title={formatDateTime(rule.expiresAt)}>
                            {closesLabel(rule.expiresAt)}
                        </span>
                    )}
                    {note && <span className="block text-copy-13 text-muted-foreground">{note}</span>}
                </span>
                <span className="font-mono text-copy-13 text-foreground">
                    {rule.ports} <span className="text-muted-foreground">{rule.protocols}</span>
                </span>
                <span className="min-w-0 truncate text-copy-13 text-muted-foreground">
                    {rule.source ? <span className="font-mono">{rule.source}</span> : "Anyone"}
                </span>
                <span className="min-w-0 truncate text-copy-13 text-muted-foreground">
                    {rule.serverName ?? "Every Server"}
                </span>
            </div>
            <span className="flex w-8 shrink-0 justify-end">
                {!rule.locked && (
                    <Button
                        variant="ghost"
                        size="icon"
                        className="size-8"
                        aria-label={`Remove ${rule.label}`}
                        disabled={removeRule.pending}
                        onClick={Actions.handler(remove)}
                    >
                        <IconTrash className="size-4" />
                    </Button>
                )}
            </span>
        </ListRow>
    );
}

/** "Closes in 42 minutes"; a rule past its time is already closed on the Servers and about to go. */
function closesLabel(expiresAt: string) {
    return new Date(expiresAt).getTime() <= Date.now() ? "Closing…" : `Closes ${formatRelativeTime(expiresAt)}`;
}

const emptyRule: FirewallRuleFormModel = {
    ports: "",
    protocol: "TCP",
    source: "",
    nodeId: EVERY_SERVER,
    description: "",
    keepOpen: "ALWAYS",
};

const keepOpenOptions: { value: FirewallRuleFormModel["keepOpen"]; label: string }[] = [
    { value: "ALWAYS", label: "Always" },
    { value: "HOUR", label: "1 hour" },
    { value: "DAY", label: "24 hours" },
    { value: "WEEK", label: "7 days" },
];

function AddFirewallRuleDialog({
    computeId,
    serverOptions,
}: {
    computeId: string;
    serverOptions: ComputeLockdownView["serverOptions"];
}) {
    const [open, setOpen] = useState(false);
    const form = useForm<FirewallRuleFormModel>({
        resolver: zodResolver(firewallRuleFormZodModel),
        defaultValues: emptyRule,
    });
    const add = useApiForm(securityContracts.addFirewallRule, {
        form,
        input: (rule) => ({
            params: { computeId },
            body: { ...rule, nodeId: rule.nodeId === EVERY_SERVER ? "" : rule.nodeId },
        }),
        onSuccess: () => {
            toast.success("Firewall rule added");
            setOpen(false);
            form.reset(emptyRule);
        },
    });
    const ports = parsePorts(form.watch("ports") ?? "");
    const exposesSensitivePort =
        !!ports && !form.watch("source") && [...SENSITIVE_PORTS].some((port) => port >= ports[0] && port <= ports[1]);

    return (
        <ActionFormDialog
            open={open}
            onOpenChange={setOpen}
            size="sm"
            form={form}
            mutation={add}
            className="contents"
            trigger={
                <Button size="sm" variant="outline">
                    Add rule
                </Button>
            }
            title="Add firewall rule"
            description="Open a port to anyone, or only to your addresses."
        >
            <DialogBody className="space-y-4">
                <div className="grid grid-cols-[minmax(0,1fr)_7rem] gap-3">
                    <InputFormField
                        control={form.control}
                        name="ports"
                        label={<>Port or range</>}
                        inputProps={{ placeholder: "5432 or 30000-30100", inputMode: "numeric" }}
                    />
                    <LabeledFormField
                        control={form.control}
                        name="protocol"
                        label={<>Protocol</>}
                        render={({ field }) => (
                            <ChoiceSelect
                                value={field.value}
                                onValueChange={field.onChange}
                                formControl
                                options={[
                                    { value: "TCP", label: "TCP" },
                                    { value: "UDP", label: "UDP" },
                                ]}
                            />
                        )}
                    />
                </div>
                <AllowedFromField form={form} />
                {exposesSensitivePort && (
                    <p className="rounded-md bg-warning/12 px-3 py-2 text-copy-13 text-warning">
                        Database or remote-desktop port. Limit it to your own addresses.
                    </p>
                )}
                <LabeledFormField
                    control={form.control}
                    name="nodeId"
                    label={<>Applies to</>}
                    render={({ field }) => (
                        <ChoiceSelect
                            value={field.value}
                            onValueChange={field.onChange}
                            formControl
                            options={[
                                { value: EVERY_SERVER, label: "Every Server" },
                                ...serverOptions.map((server) => ({ value: server.id, label: server.name })),
                            ]}
                        />
                    )}
                />
                <LabeledFormField
                    control={form.control}
                    name="keepOpen"
                    label={<>Keep open</>}
                    render={({ field }) => (
                        <ChoiceSelect
                            value={field.value}
                            onValueChange={field.onChange}
                            formControl
                            options={keepOpenOptions}
                        />
                    )}
                />
                <InputFormField
                    control={form.control}
                    name="description"
                    label={<>Note</>}
                    inputProps={{ placeholder: "Postgres for the office" }}
                />
            </DialogBody>
            <DialogFormFooter onCancel={() => setOpen(false)} submitLabel="Add rule" />
        </ActionFormDialog>
    );
}

/** Who may connect, with a button that fills in the address this browser connects to Fastploy from. */
function AllowedFromField({ form }: { form: UseFormReturn<FirewallRuleFormModel> }) {
    const { client } = useApiContext();
    const [pending, setPending] = useState(false);
    const [ipv6, setIpv6] = useState(false);
    const fillMyAddress = async () => {
        setPending(true);
        try {
            const { address } = await client.call(securityContracts.getMyAddress, {});
            form.setValue("source", address, { shouldDirty: true, shouldValidate: true });
            setIpv6(address.includes(":"));
        } catch (error) {
            toast.error(presentFailure(error).summary);
        } finally {
            setPending(false);
        }
    };
    return (
        <LabeledFormField
            control={form.control}
            name="source"
            label={<>Allowed from</>}
            description={
                ipv6
                    ? "This is your IPv6 address. If the Server sees your IPv4 address, add a rule for it too."
                    : undefined
            }
            render={({ field }) => (
                <div className="flex gap-2">
                    <FormControl>
                        <Input
                            {...field}
                            value={field.value ?? ""}
                            onChange={(event) => {
                                setIpv6(false);
                                field.onChange(event);
                            }}
                            placeholder="Anyone, or 203.0.113.0/24"
                        />
                    </FormControl>
                    <Button type="button" variant="outline" disabled={pending} onClick={Actions.handler(fillMyAddress)}>
                        My address
                    </Button>
                </div>
            )}
        />
    );
}
