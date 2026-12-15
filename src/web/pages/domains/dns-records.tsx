import { useId, useState } from "react";
import { toast } from "sonner";
import type { DomainRow } from "@/shared/contracts/app/domains";
import { domainContracts } from "@/shared/contracts/app/domains";
import { type DomainDnsRecord, describeDnsAnswers } from "@/shared/model/domain.model";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { CloudflareLogo } from "@/web/components/custom/cloudflare-logo";
import { CopyButton } from "@/web/components/custom/copy-button";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { StatusBadge, type StatusBadgeTone } from "@/web/components/ui/status-badge";
import { Switch } from "@/web/components/ui/switch";
import { useApiMutation } from "@/web/lib/api/use-api";

/**
 * The domain's records, one block each: what the record is for and whether DNS shows it, then its name and
 * value with copy buttons. Stacked rather than in columns, so long names and values wrap whole in a narrow sheet.
 */
export function DnsRecords({ domainName, records }: { domainName: string; records: DomainDnsRecord[] }) {
    return (
        <ListRowGroup>
            {records.map((record, index) => (
                <ListRow key={`${record.name} ${record.value}`} className="flex-col items-stretch gap-2">
                    <div className="flex items-start justify-between gap-3">
                        <p className="flex min-w-0 gap-2 text-copy-13">
                            <span className="font-mono">{record.type}</span>
                            <span className="min-w-0 text-muted-foreground">
                                {purpose(record, records[index - 1], domainName)}
                            </span>
                        </p>
                        <RecordBadge record={record} />
                    </div>
                    <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-1 text-copy-13">
                        <dt className="text-muted-foreground">Name</dt>
                        <RecordValue value={record.name} label={`${record.type} record name`} />
                        <dt className="text-muted-foreground">Value</dt>
                        <RecordValue value={record.value} label={`${record.type} record value`} />
                    </dl>
                    {record.state === "MISMATCH" && record.found?.length ? (
                        <p className="break-all text-copy-13 text-muted-foreground">
                            DNS shows {describeDnsAnswers(record.found)}
                        </p>
                    ) : null}
                </ListRow>
            ))}
        </ListRowGroup>
    );
}

/** What a record is for. A further A record at the same name is the next Server's address. */
function purpose(record: DomainDnsRecord, previous: DomainDnsRecord | undefined, domainName: string) {
    if (record.purpose === "TRAFFIC") {
        if (previous?.purpose === "TRAFFIC" && previous.name === record.name) {
            return "The same name again, for your next Server";
        }
        if (record.name === `*.${domainName}`) return `Sends every name under ${domainName} to your Servers`;
        if (record.name === domainName && record.type === "CNAME") {
            return `Sends ${domainName} to your Servers. At the root, use CNAME flattening or an ALIAS record`;
        }
        return `Sends ${record.name} to your Servers`;
    }
    return record.name === `_acme-challenge.${domainName}`
        ? `Keeps HTTPS working for ${domainName}, and proves it is yours`
        : "For HTTPS on this domain";
}

/** One record field, with its copy button. */
function RecordValue({ value, label }: { value: string; label: string }) {
    return (
        <dd className="flex min-w-0 items-start gap-1">
            <span className="min-w-0 flex-1 break-all font-mono">{value}</span>
            <CopyButton value={value} label={label} className="-my-1" />
        </dd>
    );
}

const stateBadges: Record<Exclude<DomainDnsRecord["state"], "FOUND">, [StatusBadgeTone, string]> = {
    PROXIED: ["success", "Through Cloudflare"],
    PROPAGATING: ["info", "Propagating"],
    MISMATCH: ["warning", "Points elsewhere"],
    MISSING: ["neutral", "Not found yet"],
};

/** Whether public DNS shows the record; one only the domain's own nameservers show yet is propagating. */
function RecordBadge({ record }: { record: DomainDnsRecord }) {
    const [tone, text] = record.state === "FOUND" ? (["success", "Found"] as const) : stateBadges[record.state];
    return (
        <StatusBadge
            tone={tone}
            icon={record.state === "PROXIED" ? <CloudflareLogo alt="" className="h-2.5 w-auto" /> : undefined}
            className="shrink-0"
        >
            {text}
        </StatusBadge>
    );
}

/**
 * Serve every subdomain: on, `*.<domain>` goes to the chosen Compute, so a new hostname there needs no record of its
 * own; off, only the hostnames Apps use are served, each on its App's Compute.
 */
export function EverySubdomain({
    domain,
    computes,
}: {
    domain: Pick<DomainRow, "id" | "name" | "computeId">;
    computes: { id: string; name: string }[];
}) {
    const id = useId();
    // With several Computes, turning it on asks which one before anything is sent.
    const [choosing, setChoosing] = useState(false);
    const serve = useApiMutation(domainContracts.setEverySubdomain, {
        onSuccess: ({ message }) => toast.success(message),
    });
    const change = (computeId: string | null) => {
        setChoosing(false);
        serve.mutate({ params: { domainId: domain.id }, body: { computeId } });
    };
    const toggle = (on: boolean) => {
        if (!on) {
            if (choosing) setChoosing(false);
            else change(null);
        } else if (computes.length === 1) change(computes[0].id);
        else setChoosing(true);
    };
    const on = domain.computeId !== null || choosing;
    return (
        <div className="flex flex-col gap-3">
            <div className="flex items-start justify-between gap-3">
                <div className="flex min-w-0 flex-col gap-1 text-copy-13">
                    <label htmlFor={id}>Serve every subdomain</label>
                    <p id={`${id}-description`} className="text-muted-foreground">
                        {domain.computeId
                            ? `Any name under ${domain.name} reaches this Compute, so a new hostname needs no DNS record of its own.`
                            : choosing
                              ? "Choose the Compute every subdomain goes to."
                              : "Only the hostnames your Apps use are served, each on its App's Compute."}
                    </p>
                </div>
                <Switch
                    id={id}
                    aria-describedby={`${id}-description`}
                    checked={on}
                    disabled={serve.isPending || computes.length === 0}
                    onCheckedChange={toggle}
                />
            </div>
            {on && (
                <ChoiceSelect
                    value={domain.computeId ?? undefined}
                    onValueChange={change}
                    placeholder="Choose a Compute"
                    options={computes.map((compute) => ({ value: compute.id, label: compute.name }))}
                    triggerProps={{ className: "w-64 max-w-full", "aria-label": "Compute" }}
                />
            )}
        </div>
    );
}
