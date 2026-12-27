import {
    IconArrowLeft,
    IconArrowRight,
    IconCheck,
    IconClockFilled,
    IconEyeFilled,
    IconInfoCircleFilled,
    IconKeyFilled,
    IconX,
} from "@tabler/icons-react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { AGENT_INSTALL_STEPS } from "@/shared/agent-protocol/v1/enroll";
import { computeContracts } from "@/shared/contracts/app/compute";
import { computeCreateZodModel } from "@/shared/model/compute-management.model";
import {
    DEFAULT_SERVER_ROLES,
    type ServerRole,
    serverRolesDescription,
    serverRolesLabel,
} from "@/shared/model/server-info.model";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { CopyButton } from "@/web/components/custom/copy-button";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { StatePage } from "@/web/components/custom/state-page";
import { Button } from "@/web/components/ui/button";
import { Input } from "@/web/components/ui/input";
import { Link } from "@/web/components/ui/link";

import { Skeleton } from "@/web/components/ui/skeleton";
import { Spinner } from "@/web/components/ui/spinner";
import { Switch } from "@/web/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";
import { useSingleFlightCallback } from "@/web/lib/hooks/use-single-flight-callback";
import { NoAccess } from "@/web/lib/permissions/can";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { cn } from "@/web/lib/utils/utils";
import { addOutcome } from "../compute-view.utils";
import { installStepLabels } from "../server-install-steps";
import { type InstallStep, useServerSetup } from "../use-server-setup";
import { Requirements } from "./requirements";

/** The "New Compute" choice: not a Compute id, which is a UUID. */
const NEW = "+new";
/** A setup code installs one Server within this long of being made. */
const CODE_LIFETIME_MS = 60 * 60 * 1000;

const RUNS = [
    { value: "both", label: "Apps and databases", roles: ["general", "database"] },
    { value: "apps", label: "Apps", roles: ["general"] },
    { value: "databases", label: "Databases", roles: ["database"] },
    { value: "builds", label: "Builds", roles: ["build"] },
    { value: "nothing", label: "Nothing", roles: [] },
] as const satisfies { value: string; label: string; roles: ServerRole[] }[];
type Runs = (typeof RUNS)[number]["value"];

/** The roles a choice of what runs here and whether it takes web traffic makes. */
function rolesOf(runs: Runs, web: boolean): ServerRole[] {
    return [...(RUNS.find(({ value }) => value === runs)?.roles ?? []), ...(web ? (["ingress"] as const) : [])];
}

const ROLE_NAMES: Record<ServerRole, string> = {
    general: "Apps",
    database: "Databases",
    build: "Builds",
    ingress: "Web traffic",
};

export default function AddServerPage() {
    const { permissions } = usePermissions();
    if (permissions && !permissions.can.manageCompute) return <NoAccess />;
    return (
        <div className="compute">
            <BreadcrumbSetter
                items={[
                    { name: "Compute", url: "/compute" },
                    { name: "Add Server", url: "/compute/add" },
                ]}
            />
            <AddServer />
        </div>
    );
}

function AddServer() {
    const list = useApiQuery(computeContracts.listComputes);
    const asked = useSearchParams().get("compute") ?? undefined;
    if (!list.data)
        return list.error ? (
            <ErrorBlock presentation={presentFailure(list.error)} onRetry={list.refetch} />
        ) : (
            <FlowSkeleton />
        );
    const computes = list.data.filter(({ status }) => status !== "DECOMMISSIONING");
    if (asked && !computes.some(({ id }) => id === asked)) return <UnknownCompute />;
    // A Compute being removed still holds its name, so a new one can't take it.
    const taken = list.data.map(({ name }) => name.toLowerCase());
    return <AddServerFlow computes={computes} taken={taken} asked={asked} />;
}

/** A link to add a Server to a Compute that is gone, or was never this Organization's. */
function UnknownCompute() {
    return (
        <StatePage
            icon={ProductIcon.compute}
            title="This Compute isn't here"
            actions={
                <>
                    <Button asChild>
                        <Link href="/compute/add">Choose a Compute</Link>
                    </Button>
                    <Button variant="outline" asChild>
                        <Link href="/compute">Open Compute</Link>
                    </Button>
                </>
            }
        >
            It was removed, or it belongs to another Organization. Choose the Compute the new Server joins.
        </StatePage>
    );
}

type ComputeOption = { id: string; name: string; status: string; serverCount?: number };

/** The Compute this flow made, so a new setup code or another Server goes to it rather than making it again. */
type Created = { id: string; name: string };

/** "Production", or the first "Production N" no Compute of the Organization has. */
function freeComputeName(taken: readonly string[]) {
    const used = new Set(taken.map((name) => name.toLowerCase()));
    if (!used.has("production")) return "Production";
    let n = 2;
    while (used.has(`production ${n}`)) n += 1;
    return `Production ${n}`;
}

type IssueTarget = { create: string } | { computeId: string; roles: ServerRole[] };

/** Issues the installer command and its setup code: for a new Compute by name, or for one more Server's roles. */
function useIssueSetup(onCreated: (created: Created) => void) {
    const server = useServerSetup();
    const queryClient = useQueryClient();
    const createCompute = useApiMutation(computeContracts.createCompute);
    const createServerSetup = useApiMutation(computeContracts.createServerSetup);
    const [issuedAt, setIssuedAt] = useState<number>();
    const issue = (target: IssueTarget) =>
        server.begin(async () => {
            if ("create" in target) {
                const issued = await createCompute.mutateAsync({ body: { name: target.create } });
                onCreated({ id: issued.computeId, name: target.create });
                void queryClient.invalidateQueries({ queryKey: ["app", "computes"] });
                setIssuedAt(Date.now());
                return issued;
            }
            const issued = await createServerSetup.mutateAsync({
                params: { computeId: target.computeId },
                body: { roles: target.roles },
            });
            setIssuedAt(Date.now());
            return issued;
        });
    return { server, issuedAt, issue };
}

/** Which Compute the Server joins, or the new one's name, and the roles it takes there. */
function useChoice(computes: ComputeOption[], taken: readonly string[], created?: Created, asked?: string) {
    const [chosen, setChosen] = useState<string>();
    const [name, setName] = useState(() => freeComputeName(taken));
    const [runs, setRuns] = useState<Runs>("both");
    const [web, setWeb] = useState(true);
    const first = computes.length === 0 && !created;
    const pick = chosen ?? asked ?? computes[0]?.id ?? NEW;
    const creating = pick === NEW;
    const compute = computes.find(({ id }) => id === pick);
    // A Compute's first Server, new or still to connect, joins with Apps and Web traffic: it takes no other roles.
    const firstServer = creating || (compute ? compute.status === "CONNECTING" : pick === created?.id);
    return {
        computes,
        taken,
        first,
        pick,
        setChosen,
        creating,
        compute,
        name,
        setName,
        runs,
        setRuns,
        web,
        setWeb,
        firstServer,
        roles: firstServer ? DEFAULT_SERVER_ROLES : rolesOf(runs, web),
        computeName: creating ? name.trim() : (compute?.name ?? (pick === created?.id ? created.name : "")),
    };
}

type Choice = ReturnType<typeof useChoice>;

/** Why a new Compute's name can't be used, if it can't. */
function nameProblem(choice: Choice) {
    if (!choice.creating) return undefined;
    const parsed = computeCreateZodModel.safeParse({ name: choice.name });
    if (!parsed.success) return parsed.error.issues[0]?.message;
    if (choice.taken.includes(choice.name.trim().toLowerCase())) return "A Compute already has this name.";
    return undefined;
}

function AddServerFlow({
    computes,
    taken,
    asked,
}: {
    computes: ComputeOption[];
    taken: readonly string[];
    asked?: string;
}) {
    const [created, setCreated] = useState<Created>();
    const choice = useChoice(computes, taken, created, asked);
    const [step, setStep] = useState<1 | 2>(1);
    const [nameError, setNameError] = useState<string>();
    const {
        server,
        issuedAt,
        issue: issueFor,
    } = useIssueSetup((made) => {
        setCreated(made);
        // The Compute exists now: the flow goes on with it, for a new code, Back, or another Server.
        choice.setChosen(made.id);
    });
    const issue = () =>
        issueFor(choice.creating ? { create: choice.name.trim() } : { computeId: choice.pick, roles: choice.roles });

    const showCommand = () => {
        const problem = nameProblem(choice);
        setNameError(problem);
        if (problem) return;
        setStep(2);
        void issue();
    };

    const back = () => {
        server.reset();
        setStep(1);
    };

    return (
        <div className="cp-flow">
            <StepBars step={step} />
            {step === 1 ? (
                <ChooseStep choice={choice} nameError={nameError} onShow={showCommand} />
            ) : (
                <RunStep
                    computeName={choice.computeName}
                    roles={choice.roles}
                    server={server}
                    issuedAt={issuedAt}
                    onNewCode={() => void issue()}
                    onBack={back}
                />
            )}
        </div>
    );
}

/** Step 1: which Compute and what the Server does, beside what the Server needs for that. */
function ChooseStep({ choice, nameError, onShow }: { choice: Choice; nameError?: string; onShow: () => void }) {
    const { first, compute, roles } = choice;
    return (
        <section>
            <ChooseHead first={first} />
            <div className="cp-cols">
                <div className="cp-col">
                    {first ? (
                        <FirstComputeField name={choice.name} onName={choice.setName} error={nameError} />
                    ) : !choice.compute && choice.pick !== NEW ? (
                        <MadeComputeField name={choice.computeName} />
                    ) : (
                        <ComputeChoice
                            computes={choice.computes}
                            pick={choice.pick}
                            onPick={choice.setChosen}
                            name={choice.name}
                            onName={choice.setName}
                            error={nameError}
                        />
                    )}
                    <RolesField
                        runs={choice.runs}
                        web={choice.web}
                        onRuns={choice.setRuns}
                        onWeb={choice.setWeb}
                        locked={choice.firstServer}
                        roles={roles}
                    />
                    <div className="cp-foot">
                        <Button variant="ghost" asChild>
                            <Link href={compute ? `/compute/${compute.id}` : "/compute"}>Cancel</Link>
                        </Button>
                        <div className="end">
                            <Button onClick={onShow} disabled={roles.length === 0}>
                                Show command
                                <IconArrowRight aria-hidden="true" />
                            </Button>
                        </div>
                    </div>
                </div>
                <RequirementsColumn roles={roles} computeName={choice.computeName} first={first} />
            </div>
        </section>
    );
}

/** The Compute this flow made, while the list of Compute catches up with it. */
function MadeComputeField({ name }: { name: string }) {
    return (
        <div className="field">
            <span className="label">Compute</span>
            <span className="hint">
                Joins <b>{name}</b>, made with the first setup code.
            </span>
        </div>
    );
}

/** A first Server starts its Compute, so the flow asks only for the Compute's name. */
function FirstComputeField({ name, onName, error }: { name: string; onName: (name: string) => void; error?: string }) {
    return (
        <div className="field">
            <div className="label">
                <label htmlFor="new-compute-name">Compute name</label>
                <HelpDot
                    label="About Compute"
                    title="A Compute is a group of Servers that share Apps"
                    sub="This Server starts it. Servers you add later join it, and Replicas spread over them for failover."
                />
            </div>
            <Input
                id="new-compute-name"
                value={name}
                onChange={(event) => onName(event.target.value)}
                aria-invalid={error ? true : undefined}
            />
            <span className={cn("hint", error && "text-danger-text")}>
                {error ?? "Where your Apps will run. Name it after the place or the purpose."}
            </span>
        </div>
    );
}

/** Which Compute the Server joins, each with what one more Server does to its failover, or a new one by name. */
function ComputeChoice({
    computes,
    pick,
    onPick,
    name,
    onName,
    error,
}: {
    computes: ComputeOption[];
    pick: string;
    onPick: (id: string) => void;
    name: string;
    onName: (name: string) => void;
    error?: string;
}) {
    const options = [
        ...computes.map((option) => ({
            id: option.id,
            name: option.name,
            outcome: addOutcome(option.serverCount ?? 0),
        })),
        { id: NEW, name: "New Compute", outcome: addOutcome(0) },
    ];
    return (
        <div className="field">
            <span className="label" id="compute-choice">
                Compute
                <HelpDot
                    label="About Compute"
                    title="A Compute is a group of Servers that share Apps"
                    sub="Replicas spread over its Servers, so more Servers means more failover."
                />
            </span>
            <div className="list-group cp-opts" role="radiogroup" aria-labelledby="compute-choice">
                {options.map((option) => (
                    <label key={option.id} className="choice">
                        <input
                            type="radio"
                            className="radio"
                            name="compute"
                            value={option.id}
                            checked={pick === option.id}
                            onChange={() => onPick(option.id)}
                        />
                        <span className="stack-2 grow">
                            <span>{option.name}</span>
                            <span className="tnum">{option.outcome}</span>
                        </span>
                    </label>
                ))}
                {pick === NEW && (
                    <div className="cp-new-fields">
                        <div className="field">
                            <label className="label" htmlFor="new-compute-name">
                                Compute name
                            </label>
                            <Input
                                id="new-compute-name"
                                value={name}
                                onChange={(event) => onName(event.target.value)}
                                aria-invalid={error ? true : undefined}
                            />
                            {error && <span className="hint text-danger-text">{error}</span>}
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}

/** What the Server needs for the roles chosen, named in the column's title. */
function RequirementsColumn({
    roles,
    computeName,
    first,
}: {
    roles: ServerRole[];
    computeName: string;
    first: boolean;
}) {
    return (
        <div className="cp-col side">
            <h2 className="col-title">
                Requirements{" "}
                <span className="for">
                    for {roles.map((role) => ROLE_NAMES[role]).join(" · ") || "no role"}
                    {computeName ? ` on Compute ${computeName}` : ""}
                </span>
            </h2>
            <Requirements roles={roles} first={first} />
        </div>
    );
}

function HelpDot({ label, title, sub }: { label: string; title: string; sub: string }) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <button type="button" className="help-dot" aria-label={label}>
                    <IconInfoCircleFilled aria-hidden="true" />
                </button>
            </TooltipTrigger>
            <TooltipContent>
                {title}
                <span className="tip-sub">{sub}</span>
            </TooltipContent>
        </Tooltip>
    );
}

/** What runs here (Apps, databases, both, Builds or nothing) and whether it takes web traffic; the line under says the role. */
function RolesField({
    runs,
    web,
    onRuns,
    onWeb,
    locked,
    roles,
}: {
    runs: Runs;
    web: boolean;
    onRuns: (runs: Runs) => void;
    onWeb: (web: boolean) => void;
    locked: boolean;
    roles: ServerRole[];
}) {
    return (
        <div className="field">
            <span className="label">
                Roles
                <HelpDot
                    label="About roles"
                    title="A Server runs Apps, databases or both, or only Builds"
                    sub="Web traffic goes with either, or alone. You can change roles later on the Compute's page."
                />
            </span>
            <div className={cn("list-group cp-roles-card", locked && "locked")}>
                <div className="row runs">
                    <div className="stack-2">
                        <span id="runs-label">What runs here</span>
                        <span>Builds need a Server of their own</span>
                    </div>
                    <ChoiceSelect
                        value={locked ? "both" : runs}
                        onValueChange={(value) => onRuns(value as Runs)}
                        disabled={locked}
                        triggerProps={{ "aria-labelledby": "runs-label", className: "ml-auto w-44" }}
                        options={RUNS}
                    />
                </div>
                <label className="row" htmlFor="web-traffic">
                    <div className="stack-2">
                        <span>Web traffic</span>
                        <span>Serves the Compute's domains on ports 80 and 443</span>
                    </div>
                    <Switch id="web-traffic" checked={locked ? true : web} onCheckedChange={onWeb} disabled={locked} />
                </label>
            </div>
            <div className="cp-role-say" aria-live="polite">
                {roles.length === 0 ? (
                    <span className="text-warn-text">Choose what runs here, Web traffic, or both.</span>
                ) : (
                    <>
                        <span>Joins as</span>
                        {roles.map((role) => (
                            <span key={role} className="chip">
                                {ROLE_NAMES[role]}
                            </span>
                        ))}
                        <span className="says">
                            {locked
                                ? "A new Compute's first Server runs Apps and databases, and serves its domains. Change its roles once it joins."
                                : serverRolesDescription(roles)}
                        </span>
                    </>
                )}
            </div>
        </div>
    );
}

/** "59:12" until the setup code stops working. */
function useTimeLeft(issuedAt: number | undefined) {
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        if (issuedAt === undefined) return;
        const timer = setInterval(() => setNow(Date.now()), 1_000);
        return () => clearInterval(timer);
    }, [issuedAt]);
    if (issuedAt === undefined) return undefined;
    const left = Math.max(0, issuedAt + CODE_LIFETIME_MS - now);
    const minutes = Math.floor(left / 60_000);
    const seconds = Math.floor((left % 60_000) / 1000);
    return { text: `${minutes}:${String(seconds).padStart(2, "0")}`, soon: left < 5 * 60_000, over: left === 0 };
}

/** What was installed, and where to go next. */
function InstalledStep({
    serverName,
    computeName,
    href,
    onAnother,
}: {
    serverName?: string | null;
    computeName: string;
    href: string;
    onAnother: () => void;
}) {
    return (
        <section>
            <div className="cp-step-head cp-done-head">
                <span className="cp-done-art">
                    <IconCheck aria-hidden="true" />
                </span>
                <div>
                    <h1>
                        <span className="mono">{serverName ?? "The Server"}</span> is installed
                    </h1>
                    <p className="lead">It is part of Compute {computeName} now, and takes Apps as its roles allow.</p>
                </div>
            </div>
            <div className="cp-foot">
                <div className="end">
                    <Button variant="outline" onClick={onAnother}>
                        Add another Server
                    </Button>
                    <Button asChild>
                        <Link href={href}>{computeName ? `Open Compute ${computeName}` : "Open Compute"}</Link>
                    </Button>
                </div>
            </div>
        </section>
    );
}

/** The installer command and the setup code to copy, and how long the code lasts. */
function CommandBox({
    setup,
    failed,
    issuedAt,
    onNewCode,
}: {
    setup: ReturnType<typeof useServerSetup>["setup"];
    failed: boolean;
    issuedAt?: number;
    onNewCode: () => void;
}) {
    const left = useTimeLeft(issuedAt);
    const newCode = useSingleFlightCallback(async () => onNewCode());
    if (!setup && failed)
        return (
            <div className="cp-cmd-body" role="alert">
                <span className="cp-expires text-danger-text">Fastploy couldn't make a setup code.</span>
                <Button size="xs" variant="outline" onClick={() => void newCode()}>
                    Try again
                </Button>
            </div>
        );
    if (!setup)
        return (
            <div className="cp-cmd-body" role="status" aria-label="Preparing the command">
                <Skeleton className="cp-skel-cmd" />
                <Skeleton className="cp-skel-code" />
                <span className="cp-expires">Preparing the command…</span>
            </div>
        );
    return (
        <div className="cp-cmd-body">
            <div className="copy-field cp-cmd">
                <span>
                    <span className="prompt">$</span>
                    {setup.command}
                </span>
                <CopyButton value={setup.command} label="installer command" />
            </div>
            <div className="copy-field cp-code-field">
                <span className="lbl">Setup code</span>
                <span className="mono">{setup.setupCode}</span>
                <CopyButton value={setup.setupCode} label="setup code" />
            </div>
            <div className="cp-expires">
                <IconClockFilled aria-hidden="true" />
                <span>
                    {left?.over ? (
                        "Expired"
                    ) : (
                        <>
                            Expires in <b className={cn(left?.soon && "text-warn-text")}>{left?.text}</b>
                        </>
                    )}{" "}
                    · installs one Server
                </span>
                <Button size="xs" variant="outline" onClick={() => void newCode()}>
                    New setup code
                </Button>
            </div>
        </div>
    );
}

/** The command and the setup code, beside the installer's steps, which tick in place; then what was installed. */
function RunStep({
    computeName,
    roles,
    server,
    issuedAt,
    onNewCode,
    onBack,
}: {
    computeName: string;
    roles: ServerRole[];
    server: ReturnType<typeof useServerSetup>;
    issuedAt?: number;
    onNewCode: () => void;
    onBack: () => void;
}) {
    const { setup, steps, installed, serverName } = server;
    const failed = steps.find(({ state }) => state === "FAILED");
    const started = steps.length > 0;
    const computeHref = setup ? `/compute/${setup.computeId}` : "/compute";

    if (installed)
        return (
            <InstalledStep serverName={serverName} computeName={computeName} href={computeHref} onAnother={onBack} />
        );

    return (
        <section>
            <div className="cp-step-head">
                <h1>{failed ? "The Server can't install yet" : "Run this on the new Server"}</h1>
                <p className="lead">
                    {failed
                        ? "A check failed, so nothing more was installed. Fix what it names, then run the command again with a new setup code."
                        : `As root. Joins Compute ${computeName} as ${serverRolesLabel(roles)}.`}
                </p>
            </div>
            <div className="cp-cols even">
                <div className="cp-col">
                    <CommandBox setup={setup} failed={server.failed} issuedAt={issuedAt} onNewCode={onNewCode} />
                    <div className="cp-notes">
                        <div>
                            <IconKeyFilled aria-hidden="true" />
                            <span>
                                Paste the setup code when the installer asks for it. It never goes on the command line,
                                so <span className="mono">ps</span> can't show it to other users of the Server.
                            </span>
                        </div>
                        <div>
                            <IconEyeFilled aria-hidden="true" />
                            <span>
                                <b>You can close this page.</b> The install continues on the Server, and the new Server
                                appears under{" "}
                                <Link className="link" href={computeHref}>
                                    {computeName ? `Compute ${computeName}` : "its Compute"}
                                </Link>
                                .
                            </span>
                        </div>
                    </div>
                    <div className="cp-foot">
                        {!started && (
                            <Button variant="ghost" onClick={onBack}>
                                <IconArrowLeft aria-hidden="true" />
                                Back
                            </Button>
                        )}
                        <div className="end">
                            <Button variant="outline" asChild>
                                <Link href={computeHref}>Close</Link>
                            </Button>
                        </div>
                    </div>
                </div>
                <div className="cp-col side">
                    <InstallSteps steps={steps} />
                </div>
            </div>
        </section>
    );
}

/** The installer's steps before the page's own "installed": the last one flips the page to what was installed. */
const LISTED_STEPS = AGENT_INSTALL_STEPS.filter((name) => name !== "installed");

/** Where the install is, in the list's head: waiting for the installer, at a step, or stopped at one. */
function installState(steps: InstallStep[]) {
    if (steps.length === 0)
        return (
            <>
                <Spinner aria-hidden="true" />
                Waiting for the installer…
            </>
        );
    const failed = LISTED_STEPS.findIndex((name) =>
        steps.some((step) => step.step === name && step.state === "FAILED"),
    );
    if (failed >= 0)
        return (
            <span className="text-danger-text">
                Stopped at step {failed + 1} of {LISTED_STEPS.length}
            </span>
        );
    const done = LISTED_STEPS.filter((name) =>
        steps.some((step) => step.step === name && (step.state === "SUCCEEDED" || step.state === "SKIPPED")),
    ).length;
    return `Step ${Math.min(done + 1, LISTED_STEPS.length)} of ${LISTED_STEPS.length}`;
}

/** Every step the installer takes, each as it reports it: waiting, running, done, or failed with its reason. */
function InstallSteps({ steps }: { steps: InstallStep[] }) {
    const reported = new Map(steps.map((step) => [step.step, step]));
    return (
        <div className="list-group cp-step-list">
            <div className="cp-install-head">
                <h2>Install</h2>
                <span className="state" role="status">
                    {installState(steps)}
                </span>
            </div>
            <ol aria-label="Install progress">
                {LISTED_STEPS.map((name) => {
                    const step = reported.get(name);
                    const state = step?.state ?? "PENDING";
                    return (
                        <li key={name} className={cn("cp-step", state.toLowerCase())}>
                            <span className="glyph" aria-hidden="true">
                                {state === "RUNNING" ? (
                                    <Spinner />
                                ) : state === "SUCCEEDED" || state === "SKIPPED" ? (
                                    <IconCheck />
                                ) : state === "FAILED" ? (
                                    <IconX />
                                ) : (
                                    <span className="pend" />
                                )}
                            </span>
                            <span className="t">{installStepLabels[name]}</span>
                            <span className="sr-only">{stateWords(state)}</span>
                            {state === "FAILED" && step?.detail && <span className="d">{step.detail}</span>}
                        </li>
                    );
                })}
            </ol>
        </div>
    );
}

function stateWords(state: string) {
    return { RUNNING: "In progress", SUCCEEDED: "Done", FAILED: "Failed", SKIPPED: "Skipped" }[state] ?? "Waiting";
}

/** Where the flow is: choosing, or running the command. */
function StepBars({ step }: { step: 1 | 2 }) {
    return (
        <div className="cp-steps">
            <span className="where">Step {step} of 2</span>
            <div className="bars">
                <span className="done" />
                <span className={cn(step === 2 && "done")} />
            </div>
        </div>
    );
}

function ChooseHead({ first }: { first: boolean }) {
    return (
        <div className="cp-step-head">
            <h1>{first ? "Add your first Server" : "Add a Server"}</h1>
            <p className="lead">
                {first
                    ? "Name the Compute it starts, then run one command on the Server. About 2 minutes."
                    : "Choose what it does, then run one command on the new Server. About 2 minutes."}
            </p>
        </div>
    );
}

/** The flow's own shape while the Compute list loads, so the page does not move when it arrives. */
function FlowSkeleton() {
    return (
        <div className="cp-flow" role="status" aria-label="Loading">
            <StepBars step={1} />
            <ChooseHead first={false} />
            <div className="cp-cols">
                <div className="cp-col">
                    <Skeleton className="h-40 w-full" />
                    <Skeleton className="h-28 w-full" />
                </div>
                <div className="cp-col side">
                    <Requirements roles={DEFAULT_SERVER_ROLES} />
                </div>
            </div>
        </div>
    );
}
