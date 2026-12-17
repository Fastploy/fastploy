import { zodResolver } from "@hookform/resolvers/zod";
import {
    IconAlertTriangleFilled,
    IconChevronDown,
    IconCirclePlusFilled,
    IconInfoCircleFilled,
    IconLockFilled,
    IconTrashFilled,
} from "@tabler/icons-react";
import { type ReactNode, useState } from "react";
import { type UseFormReturn, useForm } from "react-hook-form";
import { toast } from "sonner";
import { securityContracts } from "@/shared/contracts/app/security";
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
import { useShowAll } from "@/web/components/custom/list-limit";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { Button } from "@/web/components/ui/button";
import { DialogBody } from "@/web/components/ui/dialog";
import { FormControl } from "@/web/components/ui/form";
import { Input } from "@/web/components/ui/input";
import { useApiContext } from "@/web/lib/api/api-provider";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { cn } from "@/web/lib/utils/utils";
import { SecuritySection } from "./security-layout";
import { sshRuleNote } from "./security-overview.utils";
import { useSecurityChange } from "./security-queries";

const EVERY_SERVER = "every";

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
    const own = view.rules.filter((rule) => !rule.locked);
    const locked = view.rules.filter((rule) => rule.locked);
    const paged = useShowAll(own, { limit: 5, noun: "rules" });
    const row = (rule: FirewallRuleView) => (
        <FirewallRuleRow key={rule.id} computeId={computeId} rule={rule} note={sshRuleNote(rule, reported)} />
    );
    return (
        <SecuritySection
            id="firewall"
            title="Firewall"
            count={`${own.length} ${own.length === 1 ? "rule" : "rules"}`}
            help="Closed to the internet unless listed; the private network and Tailscale reach every port."
            actions={<AddFirewallRuleDialog computeId={computeId} serverOptions={view.serverOptions} />}
        >
            {view.lockdown === "OFF" && (
                <p className="cp-off-note">
                    <IconAlertTriangleFilled className="text-warn-text" aria-hidden="true" />
                    Lockdown is off, so these rules do nothing.
                </p>
            )}
            <div className={cn("cp-fw-wrap", view.lockdown === "OFF" && "cp-is-off")}>
                <table className="data-table cp-fw">
                    <thead>
                        <tr>
                            <th>Ports</th>
                            <th>Protocol</th>
                            <th>Allowed from</th>
                            <th>Servers</th>
                            <th>Open for</th>
                            <th>
                                <span className="sr-only">Actions</span>
                            </th>
                        </tr>
                    </thead>
                    <tbody>
                        {locked.length > 0 && <OpenedByFastploy rules={locked} row={row} />}
                        {paged.items.map(row)}
                        {own.length === 0 && (
                            <tr className="cp-fw-empty">
                                <td colSpan={6}>No rules of your own. Add one to open a port.</td>
                            </tr>
                        )}
                    </tbody>
                </table>
                {paged.more}
            </div>
            <p className="cp-fw-note">
                <IconInfoCircleFilled aria-hidden="true" />A firewall at your hosting provider must allow these ports
                too.
            </p>
        </SecuritySection>
    );
}

/** The rules Fastploy keeps open itself, folded into one row that lists their ports. */
function OpenedByFastploy({ rules, row }: { rules: FirewallRuleView[]; row: (rule: FirewallRuleView) => ReactNode }) {
    const [open, setOpen] = useState(false);
    return (
        <>
            <tr className={cn("cp-fw-group", open && "open")}>
                <td colSpan={6}>
                    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
                        <IconLockFilled aria-hidden="true" />
                        <b>Opened by Fastploy</b>
                        <span className="chip chip-plain">{rules.length}</span>
                        <span className="cp-ports-sum mono">{rules.map((rule) => rule.ports).join(" · ")}</span>
                        <IconChevronDown className="cp-chev" aria-hidden="true" />
                    </button>
                </td>
            </tr>
            {open && rules.map(row)}
        </>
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
        <tr className={cn(rule.locked && "cp-locked")}>
            <td>
                <span className="cp-port mono">{rule.ports}</span>
                <span className="cp-what">{rule.label}</span>
                {note && <span className="cp-what">{note}</span>}
            </td>
            <td>{rule.protocols}</td>
            <td className="cp-from">{rule.source ? <span className="mono">{rule.source}</span> : "Anyone"}</td>
            <td>{rule.serverName ?? "All"}</td>
            <td>
                {rule.expiresAt ? (
                    <span className="text-warn-text">
                        <ClosesAt at={rule.expiresAt} />
                    </span>
                ) : (
                    <span className="cp-quiet">Always</span>
                )}
            </td>
            <td className="cp-act">
                {rule.locked ? (
                    <IconLockFilled aria-label="Locked" className="cp-lock-mark" />
                ) : (
                    <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Remove ${rule.label}`}
                        disabled={removeRule.pending}
                        onClick={Actions.handler(remove)}
                    >
                        <IconTrashFilled />
                    </Button>
                )}
            </td>
        </tr>
    );
}

/** "Closes in 42 minutes"; a rule past its time is already closed on the Servers and about to go. */
function ClosesAt({ at }: { at: string }) {
    if (new Date(at).getTime() <= Date.now()) return "Closing…";
    return (
        <>
            Closes <RelativeTime at={at} />
        </>
    );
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
                    <IconCirclePlusFilled />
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
