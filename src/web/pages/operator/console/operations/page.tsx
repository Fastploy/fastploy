import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import { Button } from "@/web/components/ui/button";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Link } from "@/web/components/ui/link";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";
import { OperatorQuery } from "../../operator-query";
import { OperationsTable } from "../../operator-tables";

export default function OperatorOperationsPage() {
    const before = useSearchParams().get("before") ?? undefined;
    const operations = useApiQuery(appContracts.listOperatorOperations, { query: before ? { before } : {} });
    return (
        <PageShell>
            <BreadcrumbSetter items={[{ name: "Platform console", url: "/operator" }, { name: "Operations" }]} />
            <PageHeader
                title="Operations"
                trailing={
                    <HelpHint label="About Operations">
                        Deployments, backups, restores and Stack actions. Deleting an App removes its history here; the
                        Audit log keeps security events.
                    </HelpHint>
                }
            />
            <OperatorQuery query={operations}>
                {({ rows, nextCursor }) => (
                    <>
                        <OperationsTable data={rows} />
                        {(before || nextCursor) && (
                            <nav aria-label="Operations pages" className="flex justify-end gap-2">
                                {before && (
                                    <Button variant="outline" size="sm" asChild>
                                        <Link href="/operator/operations">Newest</Link>
                                    </Button>
                                )}
                                {nextCursor && (
                                    <Button variant="outline" size="sm" asChild>
                                        <Link href={`/operator/operations?before=${encodeURIComponent(nextCursor)}`}>
                                            Older
                                        </Link>
                                    </Button>
                                )}
                            </nav>
                        )}
                    </>
                )}
            </OperatorQuery>
        </PageShell>
    );
}
