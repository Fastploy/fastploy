import { IconAlertTriangleFilled as AlertTriangle } from "@tabler/icons-react";
import type { ServicePlan } from "@/shared/model/fastploy-plan.model";
import type { FileOverride, FileStackWorkspaceModel } from "@/shared/model/file-stack.model";
import EmptyState from "@/web/components/custom/empty-state";
import { Alert, AlertDescription, AlertTitle } from "@/web/components/ui/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/web/components/ui/card";
import { Checkbox } from "@/web/components/ui/checkbox";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { StatusBadge, type StatusBadgeTone } from "@/web/components/ui/status-badge";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import PlanSecrets from "./plan-secrets";
import { overrideText } from "./stack-drift.utils";
import { useOrphanDeletes } from "./stack-status";

type Tone = StatusBadgeTone;

const actionBadges: Record<ServicePlan["action"], { label: string; tone: Tone }> = {
    create: { label: "New", tone: "info" },
    update: { label: "Changes", tone: "warning" },
    unchanged: { label: "Unchanged", tone: "neutral" },
    orphaned: { label: "Removed", tone: "neutral" },
    blocked: { label: "Blocked", tone: "destructive" },
};

/** What applying the latest plan would change. The page header's Deploy Stack applies it, from every tab. */
export default function StackPlan({ stack, canWrite }: { stack: FileStackWorkspaceModel; canWrite: boolean }) {
    const { formatDateTime } = useDateFormat();
    const chosenFor = useOrphanDeletes((state) => state.planId);
    const chosenNames = useOrphanDeletes((state) => state.names);
    const plan = stack.plan;

    if (!plan)
        return (
            <EmptyState title="Not planned yet" description="Plan the file from its branch to see what it changes." />
        );

    const deleting = new Set(chosenFor === plan.id ? chosenNames : []);
    const setDeleting = (service: string, checked: boolean) => {
        const names = [...deleting].filter((name) => name !== service);
        useOrphanDeletes.setState({ planId: plan.id, names: checked ? [...names, service] : names });
    };
    const orphans = plan.services.filter(({ action }) => action === "orphaned");
    const overridesOf = new Map(stack.members.map(({ serviceName, overrides }) => [serviceName, overrides]));
    // A dashboard override the plan predates still changes on apply: the file's value comes back.
    const badgeOf = ({ service, action }: ServicePlan) =>
        actionBadges[action === "unchanged" && overridesOf.get(service)?.length ? "update" : action];
    return (
        <Card>
            <CardHeader
                actions={
                    <StatusBadge tone={plan.status === "READY" ? "success" : "destructive"}>
                        {plan.status === "READY" ? "Valid" : "Invalid"}
                    </StatusBadge>
                }
            >
                {/* The tab is named Plan, so the card is named for what was planned. */}
                <CardTitle>
                    {plan.commitSha ? (
                        <>
                            Commit <span className="font-mono">{plan.commitSha.slice(0, 7)}</span>
                        </>
                    ) : (
                        "Uploaded file"
                    )}
                </CardTitle>
                <CardDescription>{formatDateTime(plan.createdAt)}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
                {plan.issues.length > 0 && (
                    <Alert variant="destructive">
                        <AlertTriangle className="h-4 w-4" />
                        <AlertTitle>Fix fastploy.yaml</AlertTitle>
                        <AlertDescription>
                            <ul className="space-y-1 wrap-anywhere">
                                {plan.issues.map((issue) => (
                                    <li key={`${issue.path}:${issue.line}:${issue.message}`}>
                                        {issue.line ? `Line ${issue.line}` : issue.path || "File"}: {issue.message}
                                    </li>
                                ))}
                            </ul>
                        </AlertDescription>
                    </Alert>
                )}
                {plan.missingSecrets.length > 0 && <PlanSecrets stack={stack} plan={plan} canWrite={canWrite} />}
                {plan.services.length > 0 && (
                    <ListRowGroup>
                        {plan.services.map((service) => (
                            <ListRow key={service.service} density="comfortable" className="items-start">
                                <div className="min-w-0 flex-1 space-y-1 wrap-anywhere">
                                    <p className="text-copy-14">{service.service}</p>
                                    {service.reason && <p className="text-copy-13 text-danger">{service.reason}</p>}
                                    {service.warning && <p className="text-copy-13 text-warning">{service.warning}</p>}
                                    {service.changes.length > 0 && (
                                        <ul className="text-copy-13 text-muted-foreground">
                                            {service.changes.map((change) => (
                                                <li key={change}>{change}</li>
                                            ))}
                                        </ul>
                                    )}
                                    <PlanOverrides overrides={overridesOf.get(service.service)} />
                                    {service.pull && (
                                        <p className="text-copy-13 text-muted-foreground">{service.pull}</p>
                                    )}
                                    {service.action === "orphaned" && canWrite && (
                                        <div className="flex items-center gap-2 pt-1">
                                            <Checkbox
                                                id={`delete-${service.service}`}
                                                checked={deleting.has(service.service)}
                                                onCheckedChange={(checked) =>
                                                    setDeleting(service.service, checked === true)
                                                }
                                            />
                                            <label htmlFor={`delete-${service.service}`} className="text-copy-13">
                                                Delete it{service.hasData ? " and its data" : ""} when applying
                                            </label>
                                        </div>
                                    )}
                                </div>
                                <StatusBadge tone={badgeOf(service).tone}>{badgeOf(service).label}</StatusBadge>
                            </ListRow>
                        ))}
                    </ListRowGroup>
                )}
                {orphans.length > 0 && (
                    <p className="text-copy-13 text-muted-foreground">
                        Removed from the file. Applying unlinks them, and they keep running with their data until you
                        delete them.
                    </p>
                )}
            </CardContent>
        </Card>
    );
}

/** Settings saved in the dashboard that applying the plan sets back to the file's values. */
function PlanOverrides({ overrides }: { overrides?: FileOverride[] }) {
    if (!overrides?.length) return null;
    return (
        <div className="text-copy-13 text-warning">
            <p>Deploying the Stack puts back the file's values for settings changed in the dashboard:</p>
            <ul>
                {overrides.map((override) => (
                    <li key={override.key}>{overrideText(override)}</li>
                ))}
            </ul>
        </div>
    );
}
