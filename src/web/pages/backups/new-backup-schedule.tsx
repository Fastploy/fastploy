import type { AppVolume } from "@prisma/client";
import { IconCirclePlusFilled as Plus } from "@tabler/icons-react";
import { useState } from "react";
import type { StorageChoice } from "@/shared/contracts/app/backups";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { Button } from "@/web/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { Link } from "@/web/components/ui/link";
import VolumeBackupEditDialog from "@/web/pages/project/app/$appId/volumes/volume-backup-edit-overlay";

/**
 * Creates a backup schedule from the Backups page: pick the App, then the same schedule dialog the App's Storage tab
 * uses.
 */
export default function NewBackupSchedule({
    apps,
    storageConnections,
    isAdmin,
}: {
    apps: AppExtendedModel[];
    storageConnections: StorageChoice[];
    /** Only admins can add storage, so only they get a way to it. */
    isAdmin: boolean;
}) {
    const [selectedApp, setSelectedApp] = useState<AppExtendedModel>();

    if (storageConnections.length === 0) {
        return isAdmin ? (
            <Button asChild>
                <Link href="/settings/integrations">Set up storage</Link>
            </Button>
        ) : null;
    }

    const ownVolumes = (app: AppExtendedModel) =>
        app.appVolumes.filter((volume) => !volume.sharedVolumeId) as AppVolume[];

    return (
        <>
            <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild>
                    <Button disabled={apps.length === 0}>
                        <Plus /> New Backup schedule
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="max-h-80 w-64 overflow-y-auto">
                    <DropdownMenuLabel>Back up which App?</DropdownMenuLabel>
                    {apps.map((app) => (
                        <DropdownMenuItem key={app.id} onSelect={() => setSelectedApp(app)}>
                            <span className="min-w-0 flex-1">
                                <span className="block truncate">{app.name}</span>
                                <span className="block truncate text-copy-13 text-muted-foreground">
                                    {app.project.name} · {app.environment.name}
                                </span>
                            </span>
                        </DropdownMenuItem>
                    ))}
                </DropdownMenuContent>
            </DropdownMenu>
            {selectedApp && (
                <VolumeBackupEditDialog
                    key={selectedApp.id}
                    app={selectedApp}
                    volumes={ownVolumes(selectedApp)}
                    storageConnections={storageConnections}
                    open
                    onOpenChange={(open) => {
                        if (!open) setSelectedApp(undefined);
                    }}
                />
            )}
        </>
    );
}
