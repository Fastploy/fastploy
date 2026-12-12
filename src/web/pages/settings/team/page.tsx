import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import QueryTabs from "@/web/components/custom/query-tabs";
import { Skeleton } from "@/web/components/ui/skeleton";
import { TabsContent, TabsList, TabsTrigger } from "@/web/components/ui/tabs";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { NoAccess } from "@/web/lib/permissions/can";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import InvitationsCard from "./invitations-card";
import UserGroupsTable from "./user-groups-table";
import UsersTable from "./users-table";

export default function TeamPage() {
    return (
        <PageShell>
            <PageHeader title="Team" />
            <BreadcrumbSetter items={[{ name: "Settings", url: "/settings" }, { name: "Team" }]} />
            <Team />
        </PageShell>
    );
}

/** Members, invitations and groups for those who manage the team; No access for anyone else. */
function Team() {
    const { me, permissions } = usePermissions();
    const allowed = permissions?.can.manageTeam === true;
    const { data, error } = useApiQuery(appContracts.getTeam, {}, { enabled: allowed });
    if (permissions && !allowed) return <NoAccess />;
    if (error && !data) return <ErrorBlock presentation={presentFailure(error)} />;
    if (!me || !data) return <Skeleton className="h-40 w-full" />;
    return (
        <QueryTabs defaultValue="members" values={["members", "groups"]}>
            <TabsList>
                <TabsTrigger value="members">Members</TabsTrigger>
                <TabsTrigger value="groups">Groups</TabsTrigger>
            </TabsList>
            <TabsContent value="members">
                <UsersTable session={me.user} users={data.members} userGroups={data.groups} />
                <InvitationsCard invitations={data.invitations} />
            </TabsContent>
            <TabsContent value="groups">
                <UserGroupsTable projects={data.projects} userGroups={data.groups} />
            </TabsContent>
        </QueryTabs>
    );
}
