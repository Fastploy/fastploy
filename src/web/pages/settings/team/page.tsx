import { IconCirclePlusFilled as PlusIcon } from "@tabler/icons-react";
import { useState } from "react";
import type { OutputOf } from "@/shared/api/client";
import { appContracts } from "@/shared/contracts/app";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { FilterPicker } from "@/web/components/custom/filter-picker";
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
import { accessOptions } from "./access.utils";
import InvitationsCard from "./invitations-card";
import UserEditOverlay from "./user-edit-overlay";
import RoleEditOverlay from "./user-group-edit-overlay";
import UserGroupsTable from "./user-groups-table";
import UsersTable from "./users-table";
import { accessOf } from "./users-table.utils";

type Team = OutputOf<typeof appContracts.getTeam>;

export default function TeamPage() {
    return (
        <>
            <BreadcrumbSetter items={[{ name: "Settings", url: "/settings" }, { name: "Team" }]} />
            <TeamSettings />
        </>
    );
}

/** Members, invitations and groups for those who manage the team; No access for anyone else. */
function TeamSettings() {
    const { me, permissions } = usePermissions();
    const allowed = permissions?.can.manageTeam === true;
    const { data, error, refetch } = useApiQuery(appContracts.getTeam, {}, { enabled: allowed });
    const [query, setQuery] = useState("");
    const [access, setAccess] = useState("");
    const tab = useSearchParams().get("tab") === "groups" ? "groups" : "members";
    if (permissions && !allowed) {
        return (
            <>
                <SetHead title="Team" />
                <NoAccess />
            </>
        );
    }
    return (
        <>
            <SetHead title="Team" actions={<InviteButton groups={data?.groups} />} />
            {error && !data ? (
                <ErrorBlock presentation={presentFailure(error)} onRetry={refetch} />
            ) : (
                <QueryTabs defaultValue="members" values={["members", "groups"]}>
                    <TeamTools
                        data={data}
                        tab={tab}
                        query={query}
                        onQuery={setQuery}
                        access={access}
                        onAccess={setAccess}
                    />
                    {/* Both panels stand from the first frame, so each tab names a panel that is there. */}
                    <TabsContent value="members">
                        {!me || !data ? (
                            <ListLoading rows={4} />
                        ) : (
                            <>
                                <UsersTable
                                    session={me.user}
                                    users={data.members}
                                    userGroups={data.groups}
                                    query={query}
                                    access={access}
                                />
                                <InvitationsCard invitations={data.invitations} />
                            </>
                        )}
                    </TabsContent>
                    <TabsContent value="groups">
                        {!data ? (
                            <ListLoading rows={4} />
                        ) : (
                            <UserGroupsTable projects={data.projects} userGroups={data.groups} members={data.members} />
                        )}
                    </TabsContent>
                </QueryTabs>
            )}
        </>
    );
}

/** Invite opens once the groups an invitation can name are known. */
function InviteButton({ groups }: { groups?: Team["groups"] }) {
    const button = (
        <Button disabled={!groups}>
            <PlusIcon aria-hidden />
            Invite member
        </Button>
    );
    return groups ? <UserEditOverlay userGroups={groups}>{button}</UserEditOverlay> : button;
}

const ALL = "all";

/** The access filter's choices: everyone, the Owner, then each access with how many have it. */
function accessChoices(team: Team) {
    const count = (test: (member: Team["members"][number]) => boolean) => team.members.filter(test).length;
    return [
        { value: ALL, label: "All" },
        { value: "owner", label: `Owner · ${count((m) => accessOf(m) === "owner")}` },
        ...accessOptions(team.groups).map(([value, label]) => ({
            value,
            label: `${label} · ${count((m) => accessOf(m) === value)}`,
        })),
    ];
}

/**
 * The Members and Groups tabs with their counts, then for members a filter by access and the search, or Create
 * group for groups.
 */
function TeamTools({
    data,
    tab,
    query,
    onQuery,
    access,
    onAccess,
}: {
    data?: Team;
    tab: "members" | "groups";
    query: string;
    onQuery: (query: string) => void;
    access: string;
    onAccess: (access: string) => void;
}) {
    return (
        <div className="st-team-tools">
            <TabsList aria-label="Team" className="shrink-0">
                <TabsTrigger value="members">
                    Members {data && <span className="count">{data.members.length}</span>}
                </TabsTrigger>
                <TabsTrigger value="groups">
                    Groups {data && <span className="count">{data.groups.length}</span>}
                </TabsTrigger>
            </TabsList>
            {tab === "members" && data && (
                <FilterPicker
                    label="Access"
                    value={access || ALL}
                    choices={accessChoices(data)}
                    onChange={(value) => onAccess(value === ALL ? "" : value)}
                />
            )}
            {tab === "members" ? (
                <SearchInput
                    containerClassName="st-search ml-auto w-60 max-md:w-full"
                    value={query}
                    onChange={(event) => onQuery(event.target.value)}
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
    );
}
