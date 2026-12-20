import { IconTerminal2Filled as ShellIcon } from "@tabler/icons-react";
import { lazy, type ReactNode, Suspense, useState } from "react";
import { replicaLabel } from "@/shared/model/replica-info.model";
import EmptyState from "@/web/components/custom/empty-state";
import { FilterPicker } from "@/web/components/custom/filter-picker";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from "@/web/components/ui/dialog";
import FullLoadingSpinner from "@/web/components/ui/full-loading-spinner";
import { useLiveReplicas } from "@/web/lib/hooks/use-live-replicas";
import { openable, shellReplica } from "./shell-replica.utils";

const loadSession = () => import("./shell-session");
const ShellSession = lazy(loadSession);

/**
 * A shell in a running Replica of the App, one click from its trigger: it opens at once, in bash when the image has
 * it, else sh. With several Replicas a picker chooses another; `replicaId` starts in that one. The terminal's code
 * loads while the pointer is over the trigger.
 */
export function ShellDialog({
    appId,
    appName,
    replicaId,
    children,
}: {
    appId: string;
    appName: string;
    replicaId?: string;
    children: ReactNode;
}) {
    return (
        <Dialog>
            <DialogTrigger asChild onPointerEnter={() => void loadSession()} onFocus={() => void loadSession()}>
                {children}
            </DialogTrigger>
            <DialogContent size="full" className="h-[min(85dvh,820px)]">
                <DialogHeader>
                    <DialogTitle>Shell</DialogTitle>
                    <DialogDescription>
                        Run commands in {appName}'s container. Changes to its files outside its Volumes last until the
                        Replica restarts.
                    </DialogDescription>
                </DialogHeader>
                <DialogBody className="flex min-h-0 flex-col">
                    <ShellInReplica appId={appId} wanted={replicaId} />
                </DialogBody>
            </DialogContent>
        </Dialog>
    );
}

/**
 * The App's Replicas, read only while the dialog is open, and the shell in the one picked. Once a shell opened in a
 * Replica it stays there whatever later polls say: a Replica that goes away ends its shell, which says so, and only
 * the picker opens one in another.
 */
function ShellInReplica({ appId, wanted }: { appId: string; wanted?: string }) {
    const { data: replicas } = useLiveReplicas(appId);
    const [pinned, setPinned] = useState<string>();
    if (!replicas) return <FullLoadingSpinner />;
    const replicaId = pinned ?? shellReplica(replicas, wanted)?.replicaId;
    if (!replicaId)
        return (
            <EmptyState
                icon={ShellIcon}
                title="No running Replica"
                description="A shell opens in a running Replica. Deploy or start the App, then open it again."
            />
        );
    if (!pinned) setPinned(replicaId);
    const choices = replicas
        .filter((each) => openable(each) || each.replicaId === replicaId)
        .map((each) => ({
            value: each.replicaId,
            label: `Replica ${replicas.indexOf(each) + 1} · ${each.serverName}${openable(each) ? "" : ` · ${replicaLabel(each)}`}`,
        }));
    if (!choices.some(({ value }) => value === replicaId))
        choices.unshift({ value: replicaId, label: "Replica no longer running" });
    const picker = choices.length > 1 && (
        <FilterPicker label="Replica" hideLabel value={replicaId} onChange={setPinned} choices={choices} />
    );
    return (
        <Suspense fallback={<FullLoadingSpinner />}>
            {/* Another Replica is another shell: the old one closes with its terminal. */}
            <ShellSession key={replicaId} replicaId={replicaId} lead={picker || undefined} />
        </Suspense>
    );
}
