import type { ComputeDatabase } from "@/shared/contracts/app/compute";
import { computeContracts } from "@/shared/contracts/app/compute";
import type { ComputeServerModel } from "@/shared/model/compute-management.model";
import { isDatabaseServer } from "@/shared/model/server-info.model";
import { appPath } from "@/shared/utils/dashboard-paths.utils";
import { useShowAll } from "@/web/components/custom/list-limit";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { useApiQuery } from "@/web/lib/api/use-api";
import { MOVE_REFRESH_MS, MoveVolumeDialog } from "@/web/pages/project/app/$appId/volumes/move-volume-dialog";

/**
 * The databases on a Server, each with Move. A Database Server also lists those on the Compute's other Servers, since
 * giving it the role moves none by itself.
 */
export function ServerDatabases({ computeId, server }: { computeId: string; server: ComputeServerModel }) {
    const { data = [] } = useApiQuery(
        computeContracts.listComputeDatabases,
        { params: { computeId } },
        { refetchInterval: ({ state }) => (state.data?.some(({ moving }) => moving) ? MOVE_REFRESH_MS : false) },
    );
    const here = data.filter(({ serverName }) => serverName === server.name);
    const elsewhere = isDatabaseServer(server.roles) ? data.filter(({ serverName }) => serverName !== server.name) : [];
    return (
        <>
            {here.length > 0 && <Databases title="Databases" databases={here} />}
            {elsewhere.length > 0 && <Databases title="Databases on other Servers" databases={elsewhere} away />}
        </>
    );
}

function Databases({
    title,
    databases,
    away = false,
}: {
    title: string;
    databases: ComputeDatabase[];
    away?: boolean;
}) {
    const { items, more } = useShowAll(databases, { limit: 5, noun: "databases" });
    return (
        <div className="cp-drawer-sec">
            <h3>{title}</h3>
            <div className="list-group">
                {items.map((database) => (
                    <div key={database.id} className="row">
                        <span className="stack-2 grow">
                            <Link href={appPath({ ...database, appId: database.id })}>{database.name}</Link>
                            <span>
                                {database.projectName} · {database.environmentName}
                                {away && ` · on ${database.serverName}`}
                            </span>
                        </span>
                        <MoveVolumeDialog volumeId={database.volumeId} name={database.name}>
                            <Button
                                variant="outline"
                                size="xs"
                                aria-label={`${database.moving ? "Moving" : "Move"} ${database.name}`}
                            >
                                {database.moving ? "Moving…" : "Move"}
                            </Button>
                        </MoveVolumeDialog>
                    </div>
                ))}
                {more}
            </div>
        </div>
    );
}
