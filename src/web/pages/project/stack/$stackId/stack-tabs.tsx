import {
    IconAlertCircleFilled as AlertCircle,
    IconChevronDown as ChevronDown,
    IconPlayerPlayFilled as Play,
} from "@tabler/icons-react";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import { splitDetail } from "@/shared/model/alert.model";
import { databaseEngineLabel } from "@/shared/model/database-engine.model";
import { planHasChanges } from "@/shared/model/fastploy-plan.model";
import type { FileStackWorkspaceModel, StackDeploymentModel } from "@/shared/model/file-stack.model";
import { describeStatus } from "@/shared/status/registry";
import { appPath, type EnvironmentRef, stackPath } from "@/shared/utils/dashboard-paths.utils";
import { enumLabel } from "@/shared/utils/enum-label.utils";
import { ComposeEditor } from "@/web/components/custom/compose-editor";
import EmptyState from "@/web/components/custom/empty-state";
import { LearnMore } from "@/web/components/custom/learn-more";
import { useLoadMore, useShowAll } from "@/web/components/custom/list-limit";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { StatusWord } from "@/web/components/custom/status-word";
import { statusWordTone } from "@/web/components/custom/status-word.utils";
import { TechnicalDetails } from "@/web/components/custom/technical-details";
import { Alert, AlertDescription, AlertTitle } from "@/web/components/ui/alert";
import { Button } from "@/web/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/web/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/web/components/ui/collapsible";
import { Link } from "@/web/components/ui/link";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { ScrollArea, ScrollBar } from "@/web/components/ui/scroll-area";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { Switch } from "@/web/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/web/components/ui/tabs";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useTabNavigation } from "@/web/lib/hooks/use-tab-navigation";
import { Toast } from "@/web/lib/utils/toast.utils";
import { cn } from "@/web/lib/utils/utils";
import StackDrift from "./stack-drift";
import StackPlan from "./stack-plan";
import { isStackBusy } from "./stack-status";

/** What started a deployment, in words. */
const TRIGGER_LABELS: Record<string, string> = {
    MANUAL: "Manual",
    GITHUB: "Git push",
    CLI: "CLI",
    RETRY: "Retry",
    ROLLBACK: "Rollback",
    PROMOTE: "Promotion",
};

/** How many services the latest plan changes, which the Plan tab counts. */
const changedServices = (stack: FileStackWorkspaceModel) =>
    stack.plan?.services.filter(({ action }) => action !== "unchanged").length ?? 0;

/** An App's kind: "App", or its database engine. */
const memberKind = (appType: string) => (appType === "APP" ? "App" : databaseEngineLabel(appType));

/** Each App the file declares and how its last deployment went. */
function StackServices({ stack }: { stack: FileStackWorkspaceModel }) {
    const latest = stack.deployments[0];
    const members = useShowAll(stack.members, { limit: 5, noun: "Apps" });
    if (stack.members.length === 0)
        return <EmptyState title="Nothing applied yet" description="Apply the plan to create the Apps." />;
    return (
        <section aria-labelledby="stack-apps" className="space-y-3">
            <h2 id="stack-apps" className="flex items-baseline gap-2 text-heading-14">
                Apps in this Stack
                <span className="text-copy-13 tabular-nums text-muted-foreground">{stack.members.length}</span>
            </h2>
            <p className="text-copy-13 text-muted-foreground">
                Changing one opens a pull request to fastploy.yaml or keeps an override.
            </p>
            <ListRowGroup>
                {members.items.map((member) => {
                    const deployed = latest?.apps.find(({ serviceName }) => serviceName === member.serviceName);
                    return (
                        <ListRow key={member.id} asChild interactive density="comfortable">
                            <Link href={appPath({ ...stack, appId: member.appId })}>
                                <span className="mark" aria-hidden="true">
                                    {member.appType === "APP" ? <ProductIcon.app /> : <ProductIcon.database />}
                                </span>
                                <div className="min-w-0 flex-1">
                                    <p className="truncate font-mono text-copy-13">{member.serviceName}</p>
                                    <p className="text-copy-13 text-muted-foreground">
                                        {memberKind(member.appType)}
                                        {member.appName !== member.serviceName ? ` · ${member.appName}` : ""}
                                    </p>
                                </div>
                                {deployed && (
                                    <StatusWord tone={statusWordTone(deployed.status)}>
                                        {describeStatus("deployment", deployed.status).label}
                                    </StatusWord>
                                )}
                            </Link>
                        </ListRow>
                    );
                })}
                {members.more}
            </ListRowGroup>
        </section>
    );
}

function StackDeploymentItem({
    environment,
    deployment,
    open,
    onOpenChange,
    onRetry,
}: {
    environment: EnvironmentRef;
    deployment: StackDeploymentModel;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    /** Offered for a failed deployment when the viewer may retry it. */
    onRetry?: () => void;
}) {
    return (
        <Collapsible open={open} onOpenChange={onOpenChange} className="rounded-lg border">
            <div className="flex items-center gap-3 p-4">
                <CollapsibleTrigger asChild>
                    <button type="button" className="flex min-w-0 flex-1 items-center gap-3 text-left">
                        <ChevronDown className={cn("size-4 transition-transform", open && "rotate-180")} />
                        <ProductIcon.deployment className="size-4" />
                        <div className="min-w-0">
                            <p className="text-copy-14 tabular-nums">Deployment #{deployment.releaseVersion}</p>
                            <p className="text-copy-13 tabular-nums text-muted-foreground">
                                <RelativeTime at={deployment.createdAt} /> ·{" "}
                                {TRIGGER_LABELS[deployment.trigger] ?? enumLabel(deployment.trigger)}
                            </p>
                        </div>
                    </button>
                </CollapsibleTrigger>
                <StatusBadge object="stackDeployment" status={deployment.status} />
                {deployment.status === "ERROR" && onRetry && (
                    <Button size="sm" variant="outline" onClick={onRetry}>
                        <Play /> Retry
                    </Button>
                )}
            </div>
            <CollapsibleContent className="border-t">
                {deployment.errorMessage && (
                    <FailureText
                        message={deployment.errorMessage}
                        className="border-b bg-danger/5 px-3 py-3 text-copy-14 text-danger"
                    />
                )}
                <div className="divide-y">
                    {deployment.apps.map((app) => (
                        <ListRow key={app.id} asChild interactive density="comfortable">
                            <Link href={appPath({ ...environment, appId: app.appId })}>
                                <p className="min-w-0 flex-1 truncate text-copy-14">{app.serviceName}</p>
                                <StatusBadge object="deployment" status={app.status} />
                            </Link>
                        </ListRow>
                    ))}
                </div>
            </CollapsibleContent>
        </Collapsible>
    );
}

/** Why something failed; later lines hold what the Compute said, folded under "Technical details". */
function FailureText({ message, className }: { message: string; className?: string }) {
    const { summary, technical } = splitDetail(message);
    return (
        <div className={cn("space-y-1", className)}>
            <p className="wrap-anywhere">{summary}</p>
            {technical && <TechnicalDetails>{technical}</TechnicalDetails>}
        </div>
    );
}

/** How the Stack deploys. Its repository, branch and file are the page header's line, so they are not repeated here. */
function StackSettings({ stack, disabled }: { stack: FileStackWorkspaceModel; disabled: boolean }) {
    return (
        <>
            {stack.previewPullRequest === null ? (
                <DeploySettings stack={stack} disabled={disabled} />
            ) : (
                <Card>
                    <CardHeader>
                        <CardTitle>Pull request preview</CardTitle>
                        <CardDescription>
                            Preview of pull request #{stack.previewPullRequest}. Deleted when it closes.
                        </CardDescription>
                    </CardHeader>
                </Card>
            )}
        </>
    );
}

/** Whether pushes deploy, and whether pull requests get previews. */
function DeploySettings({ stack, disabled }: { stack: FileStackWorkspaceModel; disabled: boolean }) {
    const deployMode = useApiMutation(appContracts.setStackDeployMode, { problems: "caller" });
    const previews = useApiMutation(appContracts.setStackPreviews, { problems: "caller" });
    const params = { stackId: stack.id };
    const { repository } = stack;
    return (
        <>
            <Card>
                <CardHeader
                    actions={
                        <Switch
                            aria-label="Deploy on push"
                            checked={stack.autoDeploy}
                            disabled={disabled}
                            onCheckedChange={(automatic) =>
                                void Toast.fromMutation(
                                    () => deployMode.mutateAsync({ params, body: { automatic } }),
                                    automatic ? "Deploy on push on" : "Deploy on push off",
                                )
                            }
                        />
                    }
                >
                    <CardTitle>Deploy on push</CardTitle>
                    <CardDescription>
                        Pushes to <span className="font-mono">{repository.branch}</span> deploy automatically when
                        nothing needs review.
                    </CardDescription>
                </CardHeader>
            </Card>
            <Card>
                <CardHeader
                    actions={
                        <Switch
                            aria-label="Pull request previews"
                            checked={stack.previewsEnabled}
                            disabled={disabled}
                            onCheckedChange={(enabled) =>
                                void Toast.fromMutation(
                                    () => previews.mutateAsync({ params, body: { enabled } }),
                                    enabled ? "Pull request previews on" : "Pull request previews off",
                                )
                            }
                        />
                    }
                >
                    <CardTitle>Pull request previews</CardTitle>
                    <CardDescription>
                        Each pull request into <span className="font-mono">{repository.branch}</span> gets its own
                        temporary Environment. <LearnMore href="/docs/fastploy-yaml" />
                    </CardDescription>
                </CardHeader>
            </Card>
        </>
    );
}

/**
 * What the latest plan waits for, a fix to the file or a review, and why the last deployment failed. The Plan tab
 * shows the plan's problems and changes itself, so there only the failure stays; the header's badge already says
 * it failed, so the alert gives the reason.
 */
export function StackAlerts({ stack }: { stack: FileStackWorkspaceModel }) {
    const [tabName] = useTabNavigation();
    const { plan } = stack;
    const planLink = stackPath({ ...stack, stackId: stack.id, tab: "plan" });
    const onPlan = tabName === "plan";
    return (
        <>
            {plan?.status === "INVALID" && !onPlan && (
                <Alert variant="destructive">
                    <AlertCircle className="h-4 w-4" />
                    <AlertTitle>fastploy.yaml has problems</AlertTitle>
                    <AlertDescription>
                        Nothing changes until it&apos;s fixed. <Link href={planLink}>See what to fix</Link>
                    </AlertDescription>
                </Alert>
            )}
            {plan?.status === "READY" && planHasChanges(plan) && !stack.autoDeploy && !onPlan && (
                <Alert className="flex items-center justify-between gap-3 py-3">
                    <AlertTitle className="mb-0">
                        New changes{plan.commitSha && ` from ${plan.commitSha.slice(0, 7)}`}
                    </AlertTitle>
                    <Button asChild size="sm" variant="outline">
                        <Link href={planLink}>Review</Link>
                    </Button>
                </Alert>
            )}
            {stack.lifecycleError && (
                <Alert variant="destructive">
                    <AlertCircle className="h-4 w-4" />
                    <AlertDescription>
                        <FailureText message={stack.lifecycleError} />
                    </AlertDescription>
                </Alert>
            )}
        </>
    );
}

/** Overview first and Settings last, like an App; the plan and the file take the App-only tabs' place. */
export default function StackTabs({ stack, canWrite }: { stack: FileStackWorkspaceModel; canWrite: boolean }) {
    const [tabName, openTab] = useTabNavigation();
    const [openDeployments, setOpenDeployments] = useState<ReadonlySet<string>>(
        () => new Set(stack.deployments.slice(0, 1).map(({ id }) => id)),
    );
    const running = isStackBusy(stack);
    const deployments = useLoadMore(stack.deployments);

    const retryDeployment = useApiMutation(appContracts.retryStackDeployment, { problems: "caller" });
    const retry = (deploymentId: string) =>
        Toast.fromMutation(() => retryDeployment.mutateAsync({ params: { deploymentId } }), "Retry started");
    const toggleDeployment = (id: string, open: boolean) =>
        setOpenDeployments((items) => {
            const next = new Set(items);
            if (open) next.add(id);
            else next.delete(id);
            return next;
        });

    return (
        <Tabs value={tabName} onValueChange={openTab} className="space-y-4">
            <ScrollArea>
                <TabsList>
                    <TabsTrigger value="overview">Overview</TabsTrigger>
                    <TabsTrigger value="plan">
                        Plan
                        {changedServices(stack) > 0 && (
                            <span className="tabular-nums text-muted-foreground">{changedServices(stack)}</span>
                        )}
                    </TabsTrigger>
                    <TabsTrigger value="deployments">Deployments</TabsTrigger>
                    <TabsTrigger value="file">File</TabsTrigger>
                    <TabsTrigger value="settings">Settings</TabsTrigger>
                </TabsList>
                <ScrollBar orientation="horizontal" />
            </ScrollArea>

            <TabsContent value="overview" className="space-y-4">
                <StackServices stack={stack} />
            </TabsContent>

            <TabsContent value="plan" className="space-y-4">
                <StackDrift stack={stack} canWrite={canWrite} />
                <StackPlan stack={stack} canWrite={canWrite} />
            </TabsContent>

            <TabsContent value="deployments" className="space-y-4">
                <Card>
                    <CardContent>
                        {stack.deployments.length === 0 && (
                            <EmptyState title="No deployments yet" description="Apply a plan to deploy." />
                        )}
                        <div className="space-y-2">
                            {deployments.items.map((deployment) => (
                                <StackDeploymentItem
                                    key={deployment.id}
                                    environment={stack}
                                    deployment={deployment}
                                    open={openDeployments.has(deployment.id)}
                                    onOpenChange={(open) => toggleDeployment(deployment.id, open)}
                                    onRetry={canWrite ? () => void retry(deployment.id) : undefined}
                                />
                            ))}
                        </div>
                        {deployments.foot}
                    </CardContent>
                </Card>
            </TabsContent>

            <TabsContent value="file" className="space-y-4">
                <Card>
                    {/* The page title and its line already name the file. */}
                    <CardHeader>
                        <CardDescription>
                            As of the latest plan
                            {stack.plan?.commitSha ? `, commit ${stack.plan.commitSha.slice(0, 7)}` : ""}. Edit it in
                            the repository.
                        </CardDescription>
                    </CardHeader>
                    <CardContent>
                        {stack.fileText !== undefined ? (
                            <ComposeEditor value={stack.fileText} readOnly />
                        ) : (
                            <EmptyState title="Only people who can edit these Apps see the file" />
                        )}
                    </CardContent>
                </Card>
            </TabsContent>

            <TabsContent value="settings" className="space-y-4">
                <StackSettings stack={stack} disabled={!canWrite || running} />
            </TabsContent>
        </Tabs>
    );
}
