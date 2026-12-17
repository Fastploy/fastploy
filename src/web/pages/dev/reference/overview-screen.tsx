import { IconAlertCircleFilled, IconCirclePlusFilled, IconFileTextFilled } from "@tabler/icons-react";
import { Button } from "@/web/components/ui/button";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { DEPLOYMENTS, PROJECTS, type ProjectRow, SERVERS } from "./reference-data";
import { FleetCell, Meter, Mono, SectionHeading, StateChip } from "./reference-parts";
import { ReferenceShell } from "./reference-shell";

const BUSIEST = [
    { app: "web", project: "Storefront", rate: "1.2K/min", latency: "84 ms" },
    { app: "api", project: "Storefront", rate: "940/min", latency: "41 ms" },
    { app: "billing-api", project: "Billing", rate: "88/min", latency: "120 ms" },
];

function counts(project: ProjectRow) {
    const apps = project.environments.flatMap(({ apps }) => apps);
    const failed = apps.filter(({ state }) => state === "failed").length;
    const deploying = apps.filter(({ state }) => state === "deploying").length;
    const running = apps.filter(({ state }) => state === "running").length;
    return [
        `${running} running`,
        ...(deploying ? [`${deploying} deploying`] : []),
        ...(failed ? [`${failed} failed`] : []),
    ].join(" · ");
}

/** The answer first: the title says whether everything runs, the line under it what doesn't and since when. */
function Answer() {
    return (
        <div className="flex flex-col gap-4 md:flex-row md:items-start">
            <div className="min-w-0 flex-1 space-y-1">
                <h1 className="text-heading-20">All 12 Apps are running</h1>
                <p className="text-copy-14 text-muted-foreground">
                    1 deploy failed 29 min ago, its previous version still running · web in Staging is deploying ·
                    Frankfurt survives losing 1 Server
                </p>
            </div>
            <Button className="self-start">
                <IconCirclePlusFilled /> New Project
            </Button>
        </div>
    );
}

function NeedsAttention() {
    return (
        <section aria-labelledby="attention" className="space-y-3">
            <SectionHeading title="Needs attention" fact="1" />
            <div className="flex flex-col gap-3 rounded-lg border border-danger/30 bg-danger/5 p-4 md:flex-row md:items-center">
                <IconAlertCircleFilled className="size-5 shrink-0 text-danger" aria-hidden />
                <div className="min-w-0 flex-1 space-y-1">
                    <p className="text-label-14 text-foreground">
                        worker <span className="text-muted-foreground">· Storefront · Production</span>
                    </p>
                    <p className="text-copy-13 text-muted-foreground">
                        Its deploy of 7c2e0d1 stopped at Deploy: the new version exited with code 1 because{" "}
                        <Mono className="text-foreground">STRIPE_WEBHOOK_SECRET</Mono> is not set. The previous version
                        keeps running.
                    </p>
                </div>
                <div className="flex shrink-0 gap-2">
                    <Button variant="outline" size="sm">
                        <IconFileTextFilled /> Logs
                    </Button>
                    <Button variant="secondary" size="sm">
                        Add variable
                    </Button>
                </div>
            </div>
        </section>
    );
}

function ProjectLine({ project }: { project: ProjectRow }) {
    return (
        <ListRow interactive density="comfortable" className="flex-wrap gap-x-6 gap-y-3">
            <span className="min-w-0 flex-1 truncate text-label-14 text-foreground md:w-40 md:flex-none">
                {project.name}
            </span>
            <span className="text-copy-13 tabular-nums text-muted-foreground md:order-last">{counts(project)}</span>
            <div className="flex w-full min-w-0 flex-wrap items-center gap-x-6 gap-y-2 md:w-auto md:flex-1">
                {project.environments.map((environment) => (
                    <div key={environment.name} className="flex items-center gap-2">
                        <span className="text-label-12 text-muted-foreground">{environment.name}</span>
                        <span className="flex gap-1">
                            {environment.apps.map((app) => (
                                <FleetCell key={app.name} {...app} />
                            ))}
                        </span>
                    </div>
                ))}
            </div>
        </ListRow>
    );
}

function RecentDeployments() {
    return (
        <section aria-labelledby="recent" className="min-w-0 space-y-3">
            <SectionHeading
                title="Recent Deployments"
                action={
                    <a className="text-label-13 text-muted-foreground hover:text-foreground" href="#reference">
                        View all
                    </a>
                }
            />
            <ListRowGroup>
                {DEPLOYMENTS.slice(0, 5).map((deployment) => (
                    <ListRow
                        key={deployment.id}
                        interactive
                        density="comfortable"
                        className="flex-wrap gap-x-4 gap-y-2 md:flex-nowrap"
                    >
                        <StateChip state={deployment.state} className="justify-center md:w-24" />
                        <span className="ml-auto text-copy-13 tabular-nums text-muted-foreground md:hidden">
                            {deployment.ago}
                        </span>
                        <div className="w-full min-w-0 md:w-auto md:flex-1">
                            <p className="truncate text-label-14 text-foreground">
                                {deployment.app}{" "}
                                <span className="text-muted-foreground">
                                    · {deployment.project} · {deployment.environment}
                                </span>
                            </p>
                            <p className="truncate text-copy-13 text-muted-foreground">{deployment.title}</p>
                        </div>
                        <Mono className="hidden md:inline">{deployment.source}</Mono>
                        <span className="hidden w-20 shrink-0 text-right text-copy-13 tabular-nums text-muted-foreground md:inline">
                            {deployment.ago}
                        </span>
                    </ListRow>
                ))}
            </ListRowGroup>
        </section>
    );
}

function ComputeColumn() {
    return (
        <aside aria-label="Compute and usage" className="space-y-8">
            <section className="space-y-3">
                <SectionHeading title="Compute" />
                <div className="divide-y rounded-lg border">
                    <div className="space-y-1 p-4">
                        <p className="text-label-14 text-foreground">Frankfurt</p>
                        <p className="text-copy-13 text-muted-foreground">4 Servers · survives losing 1</p>
                    </div>
                    {SERVERS.map((server) => (
                        <div key={server.name} className="space-y-2 px-4 py-3">
                            <p className="font-mono text-label-13 text-foreground">{server.name}</p>
                            <Meter label="CPU" value={server.cpu} />
                            <Meter label="RAM" value={server.memory} />
                            <Meter label="Disk" value={server.disk} />
                        </div>
                    ))}
                </div>
            </section>
            <section className="space-y-3">
                <SectionHeading title="Busiest Apps" fact="last hour" />
                <ListRowGroup>
                    {BUSIEST.map((row) => (
                        <ListRow key={row.app} className="justify-between">
                            <span className="min-w-0 truncate text-label-14">
                                {row.app} <span className="text-muted-foreground">· {row.project}</span>
                            </span>
                            <span className="text-right font-mono text-label-12 tabular-nums text-muted-foreground">
                                {row.rate} · {row.latency}
                            </span>
                        </ListRow>
                    ))}
                </ListRowGroup>
            </section>
        </aside>
    );
}

/** Reference screen 1, the Overview: the status board. */
export function OverviewScreen() {
    return (
        <ReferenceShell active="Overview" crumbs={[{ label: "Overview" }]}>
            <div className="flex flex-col gap-section-gap">
                <Answer />
                <NeedsAttention />
                <section aria-labelledby="projects" className="space-y-3">
                    <SectionHeading title="Projects" fact="3" />
                    <ListRowGroup>
                        {PROJECTS.map((project) => (
                            <ProjectLine key={project.id} project={project} />
                        ))}
                    </ListRowGroup>
                </section>
                <div className="grid items-start gap-x-12 gap-y-8 lg:grid-cols-[minmax(0,1fr)_var(--container-aside)]">
                    <RecentDeployments />
                    <ComputeColumn />
                </div>
            </div>
        </ReferenceShell>
    );
}
