import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import { Skeleton } from "@/web/components/ui/skeleton";
import { useApiQuery } from "@/web/lib/api/use-api";
import RestApiKeysCard from "./rest-api-keys-card";

/** The person's API keys, made here or by `fastploy login`, in the active Organization. */
export default function ApiKeysPage() {
    const { data } = useApiQuery(appContracts.listApiKeys);
    return (
        <PageShell>
            <PageHeader title="API keys" />
            <BreadcrumbSetter items={[{ name: "Settings", url: "/settings" }, { name: "API keys" }]} />
            {data ? (
                <RestApiKeysCard apiKeys={data.apiKeys} projects={data.projects} />
            ) : (
                <Skeleton className="h-40 w-full max-w-2xl" />
            )}
        </PageShell>
    );
}
