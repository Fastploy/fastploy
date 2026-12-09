import { toast } from "sonner";
import { domainContracts } from "@/shared/contracts/app/domains";
import { type DomainDnsRecord, describeDnsAnswers } from "@/shared/model/domain.model";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { CloudflareLogo } from "@/web/components/custom/cloudflare-logo";
import { CopyButton } from "@/web/components/custom/copy-button";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { StatusBadge, type StatusBadgeTone } from "@/web/components/ui/status-badge";
import { useApiMutation } from "@/web/lib/api/use-api";

const NO_COMPUTE = "none";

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

/** Which Compute the domain's App domains point at. */
export function ComputeTarget({
    domainId,
    computeId,
    computes,
}: {
    domainId: string;
    computeId: string | null;
    computes: { id: string; name: string }[];
}) {
    const setCompute = useApiMutation(domainContracts.setDomainCompute, {
        onSuccess: ({ message }) => toast.success(message),
    });
    if (computes.length === 0) {
        return <p className="text-copy-13 text-muted-foreground">Connect Compute to use this domain.</p>;
    }
    return (
        <ChoiceSelect
            value={computeId ?? NO_COMPUTE}
            onValueChange={(value) =>
                setCompute.mutate({ params: { domainId }, body: { computeId: value === NO_COMPUTE ? null : value } })
            }
            options={[
                ...computes.map(({ id, name }) => ({ value: id, label: name })),
                { value: NO_COMPUTE, label: "No Compute" },
            ]}
            triggerProps={{ className: "w-64 max-w-full", "aria-label": "Compute" }}
        />
    );
}
