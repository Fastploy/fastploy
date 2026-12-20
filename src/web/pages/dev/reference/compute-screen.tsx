import {
    IconAlertTriangleFilled,
    IconCircleCheckFilled,
    IconCirclePlusFilled,
    IconShieldCheckFilled,
} from "@tabler/icons-react";
import { Button } from "@/web/components/ui/button";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { REFUSED_CANDIDATE, SERVERS, type ServerRow } from "./reference-data";
import { Meter, Mono, SectionHeading } from "./reference-parts";
import { ReferenceShell } from "./reference-shell";

const TABS = ["Overview", "Security", "Updates", "Settings"];

const SECURITY = [
    { title: "Firewall", line: "Lockdown Standard · 2 open ports: 80, 443" },
    { title: "Blocking", line: "3 countries blocked · 1,240 attempts turned away today" },
    { title: "Server access", line: "SSH keys only · 2 keys on every Server" },
    { title: "Activity", line: "Maya Chen removed an SSH key on fra-1 2 days ago" },
];

function Header() {
    return (
        <div className="flex flex-col gap-4 md:flex-row md:items-start">
            <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-3">
                    <h1 className="text-heading-20">Frankfurt</h1>
                    <StatusBadge tone="success" icon={<IconCircleCheckFilled aria-hidden />}>
                        Connected
                    </StatusBadge>
                </div>
                <p className="text-copy-13 text-muted-foreground">
                    4 Servers · 3 Projects · Fastploy OS 26.11.2 · built-in domain northwind.fastploy.app
                </p>
            </div>
            <Button className="self-start">
                <IconCirclePlusFilled /> Add Server
            </Button>
        </div>
    );
}

/** High availability in words, from the Control Servers that exist, with what a loss would do. */
function Availability() {
    return (
        <section aria-label="High availability" className="flex gap-4 rounded-lg border p-4">
            <IconShieldCheckFilled className="mt-1 size-5 shrink-0 text-success" aria-hidden />
            <div className="min-w-0 space-y-1">
                <p className="text-heading-16">Survives losing 1 Server</p>
                <p className="text-copy-13 text-muted-foreground">
                    fra-1, fra-2 and fra-3 are Control Servers, so the Compute keeps running if any one of them is lost.
                    Apps with two or more Replicas keep serving, PostgreSQL fails over without losing a committed write,
                    and Apps with a volume can be restored on another Server from their last Volume Backup, with your
                    confirmation.
                </p>
            </div>
        </section>
    );
}

function ServerLine({ server }: { server: ServerRow }) {
    return (
        <li className="grid gap-3 px-4 py-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_12rem] md:items-center md:gap-6">
            <div className="min-w-0 space-y-1">
                <p className="flex items-center gap-2">
                    <span className="size-2 rounded-full bg-success" aria-hidden />
                    <span className="font-mono text-label-14 text-foreground">{server.name}</span>
                    <span className="sr-only">Online</span>
                </p>
                <p className="text-copy-13 text-muted-foreground">
                    {server.size} · <Mono>{server.address}</Mono>
                </p>
            </div>
            <div className="min-w-0 space-y-1">
                <p className="flex flex-wrap gap-1">
                    {server.roles.map((role) => (
                        <StatusBadge key={role} tone="outline">
                            {role}
                        </StatusBadge>
                    ))}
                </p>
                <p className="text-copy-13 text-muted-foreground">
                    {server.path === "Direct" ? "Reached directly" : `Reached ${server.path.toLowerCase()}`}
                </p>
            </div>
            <div className="space-y-1">
                <Meter label="CPU" value={server.cpu} />
                <Meter label="RAM" value={server.memory} />
                <Meter label="Disk" value={server.disk} />
            </div>
        </li>
    );
}

function Servers() {
    return (
        <section aria-label="Servers" className="space-y-3">
            <SectionHeading title="Servers" fact="4 online" />
            <ul className="divide-y overflow-hidden rounded-lg border">
                {SERVERS.map((server) => (
                    <ServerLine key={server.name} server={server} />
                ))}
                <li className="flex gap-3 bg-warning/5 px-4 py-3">
                    <IconAlertTriangleFilled className="mt-1 size-4 shrink-0 text-warning" aria-hidden />
                    <p className="min-w-0 text-copy-13 text-muted-foreground">
                        <span className="font-mono text-foreground">{REFUSED_CANDIDATE.name}</span> runs Apps but can't
                        be a Control Server: {REFUSED_CANDIDATE.reason}
                    </p>
                </li>
            </ul>
        </section>
    );
}

function Fact({ label, value, line }: { label: string; value: string; line: string }) {
    return (
        <div className="space-y-1">
            <p className="text-copy-13 text-muted-foreground">{label}</p>
            <p className="text-heading-16 tabular-nums">{value}</p>
            <p className="text-copy-13 text-muted-foreground">{line}</p>
        </div>
    );
}

function Storage() {
    return (
        <section aria-label="Storage" className="space-y-3">
            <SectionHeading title="Storage" />
            <div className="grid gap-6 rounded-lg border p-4 md:grid-cols-3">
                <Fact label="Volumes" value="182 GB of 600 GB" line="9 volumes on the Apps Servers" />
                <Fact label="Disk" value="41–63% used" line="Across 4 Servers; amber from 70%, red from 90%" />
                <Fact
                    label="Control plane snapshots"
                    value="Every 6 hours"
                    line="Latest 1 hour ago · 28 kept in Fastploy Backups"
                />
            </div>
        </section>
    );
}

function UpdatesAndSecurity() {
    return (
        <div className="grid gap-section-gap lg:grid-cols-2">
            <section aria-label="Updates" className="min-w-0 space-y-3">
                <SectionHeading
                    title="Updates"
                    action={
                        <a href="#reference" className="text-label-13 text-muted-foreground hover:text-foreground">
                            Open
                        </a>
                    }
                />
                <ul className="divide-y rounded-lg border">
                    <li className="flex flex-col items-start gap-1 px-4 py-3 md:flex-row md:items-center md:justify-between md:gap-4">
                        <span className="text-copy-13">Fastploy OS 26.11.2</span>
                        <span className="text-copy-13 text-muted-foreground">Up to date</span>
                    </li>
                    <li className="flex flex-col items-start gap-1 px-4 py-3 md:flex-row md:items-center md:justify-between md:gap-4">
                        <span className="text-copy-13">3 security updates for fra-3</span>
                        <Button size="sm" variant="outline">
                            Install
                        </Button>
                    </li>
                    <li className="flex flex-col items-start gap-1 px-4 py-3 md:flex-row md:items-center md:justify-between md:gap-4">
                        <span className="text-copy-13">Restart window</span>
                        <span className="text-copy-13 text-muted-foreground">
                            Sundays at 02:00 UTC (03:00 Europe/Berlin)
                        </span>
                    </li>
                </ul>
            </section>
            <section aria-label="Security" className="min-w-0 space-y-3">
                <SectionHeading
                    title="Security"
                    fact="1 finding, under Updates"
                    action={
                        <a href="#reference" className="text-label-13 text-muted-foreground hover:text-foreground">
                            Open
                        </a>
                    }
                />
                <ul className="divide-y rounded-lg border">
                    {SECURITY.map((item) => (
                        <li
                            key={item.title}
                            className="flex flex-col items-start gap-1 px-4 py-3 md:flex-row md:items-center md:justify-between md:gap-4"
                        >
                            <span className="shrink-0 text-copy-13">{item.title}</span>
                            <span className="min-w-0 text-copy-13 text-muted-foreground md:truncate md:text-right">
                                {item.line}
                            </span>
                        </li>
                    ))}
                </ul>
            </section>
        </div>
    );
}

function Recovery() {
    return (
        <section aria-label="Recovery" className="space-y-3">
            <SectionHeading title="Recovery" fact="Owner only" />
            <div className="divide-y rounded-lg border">
                <div className="flex flex-col gap-3 px-4 py-3 md:flex-row md:items-center">
                    <p className="min-w-0 flex-1 text-copy-13 text-muted-foreground">
                        <span className="text-foreground">Rebuild.</span> Reinstalls every Server from Fastploy OS and
                        restores Apps and databases from their latest backups. Apps are down while it runs. It uses your
                        Organization's recovery key, kept under{" "}
                        <a href="#reference" className="text-foreground underline underline-offset-4">
                            Settings › General
                        </a>
                        .
                    </p>
                    <Button variant="destructive" size="sm">
                        Rebuild Compute
                    </Button>
                </div>
            </div>
        </section>
    );
}

/** Reference screen 5, a Compute: its health in words, its Servers, storage, updates, security and recovery. */
export function ComputeScreen() {
    return (
        <ReferenceShell active="Compute" crumbs={[{ label: "Compute" }, { label: "Frankfurt" }]}>
            <div className="flex flex-col gap-section-gap">
                <Header />
                <nav aria-label="Compute sections" className="flex gap-6 border-b text-label-14">
                    {TABS.map((tab, index) => (
                        <a
                            key={tab}
                            href="#reference"
                            aria-current={index === 0 ? "page" : undefined}
                            className={
                                index === 0
                                    ? "border-b-2 border-foreground pb-2 text-foreground"
                                    : "border-b-2 border-transparent pb-2 text-muted-foreground hover:text-foreground"
                            }
                        >
                            {tab}
                        </a>
                    ))}
                </nav>
                <Availability />
                <Servers />
                <Storage />
                <UpdatesAndSecurity />
                <Recovery />
            </div>
        </ReferenceShell>
    );
}
