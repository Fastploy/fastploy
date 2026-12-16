import { IconRefresh } from "@tabler/icons-react";
import { useRef, useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import { formatRelativeTime } from "@/shared/format/date";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { Loader } from "@/web/components/ui/loader";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import { Actions } from "@/web/lib/utils/actions.utils";
import { ConsoleHead, ConsoleSection, Dots, HelpDot } from "../../console-ui";
import { OperatorQuery } from "../../operator-query";
import { type DependencyOverview, hasSecurityFix, newerOf } from "./dependency.utils";
import { AllReleases, DependencyDetail, DependencyRow } from "./dependency-row";

const GROUPS: DependencyOverview["group"][] = ["Server runtime", "Builds and registry", "Databases", "Control plane"];

function summary(dependencies: DependencyOverview[]) {
    const checked = dependencies.flatMap((dependency) => ("error" in dependency ? [] : [dependency]));
    const behind = checked.filter(({ newer }) => newer.length);
    const security = behind.filter(hasSecurityFix);
    const oldest = checked.map(({ checkedAt }) => checkedAt).sort()[0];
    const unchecked = dependencies.length - checked.length;
    return [
        behind.length
            ? `${behind.length} of ${dependencies.length} have newer releases`
            : `${checked.length} of ${dependencies.length} on their newest release`,
        security.length > 0 && `${security.length} with security fixes`,
        unchecked > 0 && `${unchecked} not checked`,
        oldest && `Checked ${formatRelativeTime(oldest)}`,
    ];
}

/** The one opened first: one with a security fix, else one with a newer release, else the first. */
const firstPick = (dependencies: DependencyOverview[]) =>
    (
        dependencies.find(hasSecurityFix) ??
        dependencies.find((dependency) => newerOf(dependency).length) ??
        dependencies[0]
    )?.id ?? null;

/**
 * Every pinned dependency against upstream, by what it serves. The one picked shows beside the list; on a narrow page
 * it opens under its own row, where picking it again closes it.
 */
function DependencyList({ data }: { data: DependencyOverview[] }) {
    const [picked, setPicked] = useState<string | null>(() => firstPick(data));
    const pane = useRef<HTMLElement>(null);
    const open = data.find((dependency) => dependency.id === picked);
    const select = (id: string) => {
        const narrow = pane.current ? getComputedStyle(pane.current).display === "none" : false;
        setPicked(narrow && picked === id ? null : id);
    };
    return (
        <div className="op-dep-layout">
            <div className="op-dep-list">
                {GROUPS.map((group) => {
                    const members = data.filter((dependency) => dependency.group === group);
                    return (
                        members.length > 0 && (
                            <ConsoleSection key={group} title={group}>
                                <div className="list-group">
                                    {members.map((dependency) => (
                                        <DependencyRow
                                            key={dependency.id}
                                            dependency={dependency}
                                            selected={dependency.id === picked}
                                            onSelect={() => select(dependency.id)}
                                        />
                                    ))}
                                </div>
                            </ConsoleSection>
                        )
                    );
                })}
            </div>
            <section
                ref={pane}
                id="dependency-pane"
                className="op-dep-pane"
                aria-live="polite"
                aria-label="Selected dependency"
            >
                {open && (
                    <>
                        <div className="section-head">
                            <h2>{open.name}</h2>
                            <span className="count mono">{open.current}</span>
                            <div className="actions">
                                <AllReleases dependency={open} />
                            </div>
                        </div>
                        <div className="list-group">
                            <DependencyDetail dependency={open} />
                        </div>
                    </>
                )}
            </section>
        </div>
    );
}

export default function OperatorDependenciesPage() {
    const dependencies = useApiQuery(appContracts.listOperatorDependencies);
    const check = useApiMutation(appContracts.checkDependencies);
    return (
        <>
            <BreadcrumbSetter items={[{ name: "Platform console", url: "/operator" }, { name: "Dependencies" }]} />
            <ConsoleHead
                loading={dependencies.data === undefined}
                title="Dependencies"
                help={
                    <HelpDot
                        tip="Fastploy compares each pinned version with upstream every six hours"
                        sub="Check now asks again."
                    />
                }
                sub={dependencies.data && <Dots items={summary(dependencies.data)} />}
                actions={
                    <button
                        type="button"
                        className="btn btn-primary"
                        disabled={check.isPending}
                        onClick={Actions.handler(() => check.mutateAsync({}))}
                    >
                        {check.isPending ? <Loader size="sm" tone="ink" /> : <IconRefresh aria-hidden />}
                        {check.isPending ? "Checking…" : "Check now"}
                    </button>
                }
            />
            <OperatorQuery query={dependencies}>{(data) => <DependencyList data={data} />}</OperatorQuery>
        </>
    );
}
