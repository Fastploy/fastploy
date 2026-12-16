import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/web/components/ui/tabs";
import { useSearchParams, useSetSearchParam } from "@/web/lib/hooks/use-search-params";
import BuildsTable from "../builds/builds-table";
import DeploymentsList from "./deployments-list";

const VIEWS = ["history", "builds"] as const;
type View = (typeof VIEWS)[number];

/** Each App's live status is Monitoring's Apps table, so this page holds what shipped and what was built. */
export default function DeploymentsView() {
    const searchParams = useSearchParams();
    const changeView = useSetSearchParam("view");
    const requested = searchParams.get("view");
    const view: View = VIEWS.includes(requested as View) ? (requested as View) : "history";

    return (
        <Tabs value={view} onValueChange={changeView}>
            <TabsList>
                <TabsTrigger value="history">History</TabsTrigger>
                <TabsTrigger value="builds">Builds</TabsTrigger>
            </TabsList>
            <TabsContent value="history">
                <DeploymentsList />
            </TabsContent>
            <TabsContent value="builds" className="space-y-4">
                <BuildsTable />
            </TabsContent>
        </Tabs>
    );
}
