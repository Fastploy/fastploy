import {
    IconArrowsMaximize,
    IconBinaryTreeFilled,
    IconBrandDocker,
    IconBrandGithubFilled,
    IconChevronRight,
    IconClockFilled,
    IconDatabaseFilled,
    IconDotsFilled,
    IconFileCodeFilled,
    IconGitPullRequest,
    IconLockFilled,
    IconTrafficLightsFilled,
    IconTrashFilled,
} from "@tabler/icons-react";
import { type ComponentType, type ReactNode, useState } from "react";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Button } from "@/web/components/ui/button";
import { Input } from "@/web/components/ui/input";
import { Label } from "@/web/components/ui/label";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { Switch } from "@/web/components/ui/switch";
import { cn } from "@/web/lib/utils/utils";
import { Mono, StateDot } from "./reference-parts";
import { ReferenceShell } from "./reference-shell";

type SectionSpec = { id: string; title: string; icon: ComponentType<{ className?: string }> };

/** 11 sections, in this order. */
const SECTIONS: SectionSpec[] = [
    { id: "source", title: "Source", icon: IconFileCodeFilled },
    { id: "build", title: "Build", icon: ProductIcon.build },
    { id: "deploy", title: "Deploy", icon: ProductIcon.deployment },
    { id: "scale", title: "Scale", icon: IconArrowsMaximize },
    { id: "networking", title: "Networking", icon: IconBinaryTreeFilled },
    { id: "access", title: "Access", icon: IconLockFilled },
    { id: "health", title: "Health check", icon: IconTrafficLightsFilled },
    { id: "storage", title: "Storage", icon: IconDatabaseFilled },
    { id: "cron-jobs", title: "Cron jobs", icon: IconClockFilled },
    { id: "previews", title: "Previews", icon: IconGitPullRequest },
    { id: "danger", title: "Danger zone", icon: IconTrashFilled },
];

const TABS = ["Overview", "Deployments", "Logs", "Variables", "Settings"];

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
    return (
        <div className="space-y-2">
            <Label className="block text-label-14">{label}</Label>
            {children}
            {hint && <p className="text-copy-13 text-muted-foreground">{hint}</p>}
        </div>
    );
}

/** A reservation and a ceiling side by side. */
function Limits({ label, reserved, most }: { label: string; reserved: string; most: string }) {
    return (
        <div className="grid grid-cols-[6rem_minmax(0,1fr)_minmax(0,1fr)] items-center gap-3">
            <span className="text-label-14">{label}</span>
            <Input aria-label={`${label} reserved`} defaultValue={reserved} className="tabular-nums" />
            <Input aria-label={`${label} at most`} defaultValue={most} className="tabular-nums" />
        </div>
    );
}

function Advanced({ summary }: { summary: string }) {
    return (
        <button
            type="button"
            className="flex items-start gap-1 text-left text-label-13 text-muted-foreground hover:text-foreground focus-visible:focus-ring"
        >
            <IconChevronRight className="size-4 shrink-0" aria-hidden />
            <span>
                Advanced <span className="text-tertiary">· {summary}</span>
            </span>
        </button>
    );
}

function ToggleRow({ label, line, on }: { label: string; line: string; on: boolean }) {
    return (
        <div className="flex items-start justify-between gap-6">
            <div className="space-y-1">
                <p className="text-label-14">{label}</p>
                <p className="text-copy-13 text-muted-foreground">{line}</p>
            </div>
            <Switch defaultChecked={on} aria-label={label} />
        </div>
    );
}

function Choice({ label, options, value }: { label: string; options: string[]; value: string }) {
    // The sample's value until someone picks another.
    const [picked, setPicked] = useState<string>();
    return (
        <SegmentedControl value={picked ?? value} onValueChange={setPicked} aria-label={label}>
            {options.map((option) => (
                <SegmentedControlItem key={option} value={option}>
                    {option}
                </SegmentedControlItem>
            ))}
        </SegmentedControl>
    );
}

/** Each section's body: what most Apps need, the rest folded under its own Advanced. */
const BODIES: Record<string, ReactNode> = {
    source: (
        <div className="flex items-center gap-3 rounded-lg border px-3 py-3">
            <IconBrandGithubFilled className="size-5 shrink-0" aria-hidden />
            <div className="min-w-0 flex-1">
                <p className="truncate text-label-14">northwind/storefront</p>
                <p className="truncate text-copy-13 text-muted-foreground">
                    Branch main · folder services/api · deploys 7c2e0d1
                </p>
            </div>
            <Button variant="outline" size="sm">
                Change
            </Button>
        </div>
    ),
    build: (
        <>
            <Field label="Build with" hint="Found services/api/Dockerfile, so Fastploy builds with it.">
                <Choice label="Build with" options={["Automatic", "Dockerfile"]} value="Dockerfile" />
            </Field>
            <Advanced summary="build arguments, Dockerfile path" />
        </>
    ),
    deploy: (
        <>
            <Field label="Start command" hint="Empty runs the image's own command.">
                <Input aria-label="Start command" placeholder="Image default" className="font-mono" />
            </Field>
            <Field
                label="Before each deploy"
                hint="Runs in the new version before it goes live. A failure keeps the running one."
            >
                <Input aria-label="Before each deploy" defaultValue="npm run migrate" className="font-mono" />
            </Field>
            <ToggleRow label="Deploy on push" line="A push to main deploys what is saved." on />
            <Advanced summary="Deploy hook, watch paths" />
        </>
    ),
    scale: (
        <>
            <Field label="Replicas" hint="Two or more spread across Servers, so losing one keeps the App up.">
                <Choice label="Replica mode" options={["Fixed", "Autoscale"]} value="Fixed" />
            </Field>
            <div className="flex items-center gap-3">
                <Input type="number" defaultValue={2} aria-label="Replicas" className="w-24 tabular-nums" />
                <span className="text-copy-13 text-muted-foreground">Replicas on fra-1 and fra-2</span>
            </div>
            <div className="grid grid-cols-[6rem_minmax(0,1fr)_minmax(0,1fr)] gap-3 text-label-12 text-muted-foreground">
                <span />
                <span>Reserved</span>
                <span>At most</span>
            </div>
            <Limits label="CPU, cores" reserved="0.5" most="2" />
            <Limits label="Memory, MB" reserved="512" most="1024" />
            <p className="text-copy-13 text-muted-foreground">
                Each Replica is guaranteed what it reserves and stopped from taking more than its most.
            </p>
        </>
    ),
    networking: (
        <>
            <p className="text-label-14">Public networking</p>
            <div className="divide-y rounded-lg border">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-3">
                    <span className="min-w-0 flex-1 text-copy-13">api.northwind.co</span>
                    <span className="text-copy-13 text-success">Live</span>
                </div>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-3">
                    <span className="min-w-0 flex-1 text-copy-13">
                        api.northwind.fastploy.app <span className="text-muted-foreground">· Generated domain</span>
                    </span>
                    <span className="text-copy-13 text-success">Live</span>
                </div>
            </div>
            <p className="text-label-14">Private networking</p>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border px-3 py-3">
                <span className="text-copy-13 text-muted-foreground">Private domain</span>
                <Mono className="text-foreground">api</Mono>
                <span className="min-w-0 flex-1 text-copy-13 text-muted-foreground">port 9090 inside Production</span>
            </div>
        </>
    ),
    access: (
        <>
            <Field label="Protection" hint="Who reaches api.northwind.co.">
                <Choice label="Protection" options={["Off", "Password", "Team"]} value="Off" />
            </Field>
            <Advanced summary="traffic protection, allowed addresses, traffic rules" />
        </>
    ),
    health: (
        <ToggleRow
            label="Check health"
            line="GET /healthz on 8080 every 10 s; a Replica gets traffic once it answers."
            on
        />
    ),
    storage: (
        <div className="flex flex-col gap-3 rounded-lg border px-3 py-3 md:flex-row md:items-center">
            <p className="min-w-0 flex-1 text-copy-13 text-muted-foreground">
                No volumes. Files the App writes are gone after each deploy; add a volume to keep them.
            </p>
            <Button variant="outline" size="sm">
                Add volume
            </Button>
        </div>
    ),
    "cron-jobs": (
        <div className="flex flex-col gap-1 rounded-lg border px-3 py-3 md:flex-row md:items-center md:gap-4">
            <Mono className="text-foreground">npm run report:nightly</Mono>
            <span className="min-w-0 flex-1 text-copy-13 text-muted-foreground">
                Every day at 02:00 UTC (03:00 GMT+1) · last run Done 8 hours ago
            </span>
        </div>
    ),
    previews: (
        <ToggleRow
            label="Preview pull requests"
            line="Each pull request to main gets its own api in Staging, deleted when it closes."
            on={false}
        />
    ),
    danger: (
        <div className="flex flex-col gap-3 md:flex-row md:items-center">
            <p className="min-w-0 flex-1 text-copy-13 text-muted-foreground">
                Deletes api with its domains, its cron job and its Deploy hook.
            </p>
            <Button variant="destructive" size="sm">
                <IconTrashFilled /> Delete App
            </Button>
        </div>
    ),
};

/** One stop on the rail: the section's icon on the line, its title, then its body. */
function Stop({ section, last }: { section: SectionSpec; last: boolean }) {
    const Icon = section.icon;
    return (
        <section
            id={section.id}
            aria-labelledby={`${section.id}-title`}
            className="relative grid grid-cols-[2rem_minmax(0,1fr)] gap-4 pb-12"
        >
            {!last && <span aria-hidden className="absolute bottom-0 left-4 top-8 w-px bg-border" />}
            <span className="relative flex size-8 items-center justify-center rounded-full border bg-background">
                <Icon className="size-4 text-muted-foreground" />
            </span>
            <div className="min-w-0 space-y-4">
                <h2 id={`${section.id}-title`} className="flex h-8 items-center text-heading-16">
                    {section.title}
                </h2>
                {BODIES[section.id]}
            </div>
        </section>
    );
}

function AppHeader() {
    return (
        <div className="flex flex-col gap-4 md:flex-row md:items-start">
            <div className="flex min-w-0 flex-1 items-start gap-3">
                <span className="flex size-10 shrink-0 items-center justify-center rounded-lg border bg-card">
                    <IconBrandDocker className="size-5" aria-hidden />
                </span>
                <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-3">
                        <h1 className="text-heading-20">api</h1>
                        <StateDot state="running" />
                    </div>
                    <p className="truncate text-copy-13 text-muted-foreground">
                        Dockerfile · northwind/storefront · main · <Mono>7c2e0d1</Mono> · api.northwind.co
                    </p>
                </div>
            </div>
            <div className="flex shrink-0 gap-2">
                <Button variant="brand">
                    <ProductIcon.deployment /> Deploy
                </Button>
                <Button variant="outline" size="icon" aria-label="More actions">
                    <IconDotsFilled />
                </Button>
            </div>
        </div>
    );
}

/** Reference screen 3, App settings: 11 sections on one rail, each with its own Advanced. */
export function AppSettingsScreen() {
    return (
        <ReferenceShell
            active="Projects"
            crumbs={[{ label: "Storefront" }, { label: "Production", chip: true }, { label: "api" }]}
        >
            <div className="flex flex-col gap-section-gap">
                <AppHeader />
                <nav aria-label="App" className="-mx-page-gutter overflow-x-auto px-page-gutter">
                    <ul className="flex min-w-max gap-6 border-b text-label-14">
                        {TABS.map((tab) => (
                            <li key={tab}>
                                <a
                                    href="#reference"
                                    aria-current={tab === "Settings" ? "page" : undefined}
                                    className={cn(
                                        "block border-b-2 pb-2",
                                        tab === "Settings"
                                            ? "border-foreground text-foreground"
                                            : "border-transparent text-muted-foreground hover:text-foreground",
                                    )}
                                >
                                    {tab}
                                </a>
                            </li>
                        ))}
                    </ul>
                </nav>
                <div className="grid gap-12 lg:grid-cols-[minmax(0,40rem)_12rem]">
                    <div>
                        {SECTIONS.map((section, index) => (
                            <Stop key={section.id} section={section} last={index === SECTIONS.length - 1} />
                        ))}
                    </div>
                    <nav aria-label="Settings sections" className="hidden lg:block">
                        <ul className="sticky top-16 space-y-1 text-label-13">
                            {SECTIONS.map((section, index) => (
                                <li key={section.id}>
                                    <a
                                        href={`#${section.id}`}
                                        className={cn(
                                            "block rounded-md px-2 py-1 hover:text-foreground",
                                            index === 0 ? "text-foreground" : "text-muted-foreground",
                                        )}
                                    >
                                        {section.title}
                                    </a>
                                </li>
                            ))}
                        </ul>
                    </nav>
                </div>
            </div>
        </ReferenceShell>
    );
}
