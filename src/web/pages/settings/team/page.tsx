import { IconCirclePlusFilled as PlusIcon } from "@tabler/icons-react";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import QueryTabs from "@/web/components/custom/query-tabs";
import { SearchInput } from "@/web/components/custom/search-input";
import { Button } from "@/web/components/ui/button";
import { TabsContent, TabsList, TabsTrigger } from "@/web/components/ui/tabs";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";
import { NoAccess } from "@/web/lib/permissions/can";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { ListLoading } from "../settings-loading";
import { SetHead } from "../settings-parts";
import InvitationsCard from "./invitations-card";
import UserEditOverlay from "./user-edit-overlay";
import RoleEditOverlay from "./user-group-edit-overlay";
import UserGroupsTable from "./user-groups-table";
import UsersTable from "./users-table";

export default function TeamPage() {
    return (
        <>
            <BreadcrumbSetter items={[{ name: "Settings", url: "/settings" }, { name: "Team" }]} />
            <Team />
        </>
    );
}

/** Members, invitations and groups for those who manage the team; No access for anyone else. */
function Team() {
    const { me, permissions } = usePermissions();
    const allowed = permissions?.can.manageTeam === true;
    const { data, error } = useApiQuery(appContracts.getTeam, {}, { enabled: allowed });
    const [query, setQuery] = useState("");
    const tab = useSearchParams().get("tab") === "groups" ? "groups" : "members";
    if (permissions && !allowed) {
        return (
            <>
                <SetHead title="Team" />
                <NoAccess />
            </>
        );
    }
    const invite = data ? (
        <UserEditOverlay userGroups={data.groups}>
            <Button>
                <PlusIcon aria-hidden />
                Invite member
            </Button>
        </UserEditOverlay>
    ) : (
        <Button disabled>
            <PlusIcon aria-hidden />
            Invite member
        </Button>
    );
    return (
        <>
            <SetHead title="Team" actions={invite} />
            {error && !data ? (
                <ErrorBlock presentation={presentFailure(error)} />
            ) : (
                <QueryTabs defaultValue="members" values={["members", "groups"]}>
                    <div className="st-team-tools">
                        <TabsList aria-label="Team">
                            <TabsTrigger value="members">
                                Members {data && <span className="count">{data.members.length}</span>}
                            </TabsTrigger>
                            <TabsTrigger value="groups">
                                Groups {data && <span className="count">{data.groups.length}</span>}
                            </TabsTrigger>
                        </TabsList>
                        {tab === "members" ? (
                            <SearchInput
                                containerClassName="st-search"
                                value={query}
                                onChange={(event) => setQuery(event.target.value)}
                                placeholder="Search members"
                                aria-label="Search members"
                            />
                        ) : data ? (
                            <RoleEditOverlay projects={data.projects}>
                                <Button size="sm" variant="outline">
                                    <PlusIcon aria-hidden />
                                    Create group
                                </Button>
                            </RoleEditOverlay>
                        ) : null}
                    </div>
                    {!me || !data ? (
                        <ListLoading rows={4} />
                    ) : (
                        <>
                            <TabsContent value="members">
                                <UsersTable
                                    session={me.user}
                                    users={data.members}
                                    userGroups={data.groups}
                                    query={query}
                                />
                                <InvitationsCard invitations={data.invitations} />
                            </TabsContent>
                            <TabsContent value="groups">
                                <UserGroupsTable
                                    projects={data.projects}
                                    userGroups={data.groups}
                                    members={data.members}
                                />
                            </TabsContent>
                        </>
                    )}
                </QueryTabs>
            )}
        </>
    );
}
