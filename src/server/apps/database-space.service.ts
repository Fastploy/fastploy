import dataAccess from "../adapters/db.client";
import databaseExecService from "./database-exec.service";
import { databaseSpaceCommand, databaseSpaceOf } from "./database-space.utils";

class DatabaseSpaceService {
    /** Counted in the running database's folder; null when it does not answer. */
    async of(appId: string) {
        const app = await dataAccess.client.app.findUniqueOrThrow({
            where: { id: appId },
            select: {
                id: true,
                name: true,
                appType: true,
                appVolumes: {
                    where: { sharedVolumeId: null },
                    select: { id: true, containerMountPath: true },
                    orderBy: { createdAt: "asc" },
                    take: 1,
                },
            },
        });
        const [volume] = app.appVolumes;
        const command = volume && databaseSpaceCommand(app.appType, volume.containerMountPath);
        if (!command) return null;
        const output = await databaseExecService.run(app, command).catch(() => "");
        const space = databaseSpaceOf(app.appType, output);
        return space && { volumeId: volume.id, ...space };
    }
}

const databaseSpaceService = new DatabaseSpaceService();
export default databaseSpaceService;
