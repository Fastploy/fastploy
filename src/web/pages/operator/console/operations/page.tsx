import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { Link } from "@/web/components/ui/link";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";
import { plural } from "../../console-format";
import { ConsoleHead, HelpDot } from "../../console-ui";
import { OperatorQuery } from "../../operator-query";
import { OperationsTable } from "../../operator-tables";

/** Operations: the newest Deployments, backups, restores and Stack actions across every Organization, a page at a time. */
export default function OperatorOperationsPage() {
    const before = useSearchParams().get("before") ?? undefined;
    const operations = useApiQuery(appContracts.listOperatorOperations, { query: before ? { before } : {} });
    return (
        <>
            <BreadcrumbSetter items={[{ name: "Platform console", url: "/operator" }, { name: "Operations" }]} />
            <ConsoleHead
                title="Operations"
                help={
                    <HelpDot
                        tip="Deployments, backups, restores and Stack actions"
                        sub="Deleting an App removes its history here; the Audit log keeps security events."
                    />
                }
            />
            <OperatorQuery query={operations}>
                {({ rows, nextCursor }) => (
                    <OperationsTable
                        data={rows}
                        pager={{
                            text: before
                                ? `${plural(rows.length, "older operation")}`
                                : `The newest ${plural(rows.length, "operation")}`,
                            actions: (before || nextCursor) && (
                                <nav aria-label="Operations pages" className="flex gap-2">
                                    {before && (
                                        <Link href="/operator/operations" className="btn btn-sm">
                                            Newest
                                        </Link>
                                    )}
                                    {nextCursor && (
                                        <Link
                                            href={`/operator/operations?before=${encodeURIComponent(nextCursor)}`}
                                            className="btn btn-sm"
                                        >
                                            Older
                                        </Link>
                                    )}
                                </nav>
                            ),
                        }}
                    />
                )}
            </OperatorQuery>
        </>
    );
}
