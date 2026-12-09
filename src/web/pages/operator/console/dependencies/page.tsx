import type { OutputOf } from "@/shared/api/client";
import { appContracts } from "@/shared/contracts/app";
import { formatRelativeTime } from "@/shared/format/date";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import PageHeader, { PageSection, PageShell } from "@/web/components/custom/page-header";
import { Button } from "@/web/components/ui/button";
import { HelpHint } from "@/web/components/ui/help-hint";
import { ListRowGroup } from "@/web/components/ui/list-row";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import { Actions } from "@/web/lib/utils/actions.utils";
import { OperatorQuery } from "../../operator-query";
import { DependencyRow } from "./dependency-row";

type Dependency = OutputOf<typeof appContracts.listOperatorDependencies>[number];

const GROUPS: Dependency["group"][] = ["Server runtime", "Builds and registry", "Databases", "Control plane"];

function summary(dependencies: Dependency[]) {
    const checked = dependencies.flatMap((dependency) => ("error" in dependency ? [] : [dependency]));
    const behind = checked.filter(({ newer }) => newer.length);
    const security = behind.filter(({ newer }) => newer.some((release) => release.security));
    const oldest = checked.map(({ checkedAt }) => checkedAt).sort()[0];
    const unchecked = dependencies.length - checked.length;
    const state = behind.length
        ? `${behind.length} of ${dependencies.length} have newer releases`
        : `${checked.length} of ${dependencies.length} on their newest release`;
    return [
        state,
        security.length ? `${security.length} with security fixes` : "",
        unchecked ? `${unchecked} not checked` : "",
        oldest ? `Checked ${formatRelativeTime(oldest)}` : "",
    ]
        .filter(Boolean)
        .join(" · ");
}

export default function OperatorDependenciesPage() {
    const dependencies = useApiQuery(appContracts.listOperatorDependencies);
    const check = useApiMutation(appContracts.checkDependencies);
    return (
        <PageShell>
            <BreadcrumbSetter items={[{ name: "Platform console", url: "/operator" }, { name: "Dependencies" }]} />
            <PageHeader
                title="Dependencies"
                description={dependencies.data && summary(dependencies.data)}
                trailing={
                    <HelpHint label="About these checks">
                        Fastploy compares each pinned version with upstream every six hours. Check now asks again.
                    </HelpHint>
                }
                actions={
                    <Button disabled={check.isPending} onClick={Actions.handler(() => check.mutateAsync({}))}>
                        Check now
                    </Button>
                }
            />
            <OperatorQuery query={dependencies}>
                {(data) =>
                    GROUPS.map((group) => {
                        const members = data.filter((dependency) => dependency.group === group);
                        return (
                            members.length > 0 && (
                                <PageSection key={group} title={group}>
                                    <ListRowGroup>
                                        {members.map((dependency) => (
                                            <DependencyRow key={dependency.id} dependency={dependency} />
                                        ))}
                                    </ListRowGroup>
                                </PageSection>
                            )
                        );
                    })
                }
            </OperatorQuery>
        </PageShell>
    );
}
