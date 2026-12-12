import path from "node:path";
import type { App, AppPort } from "@prisma/client";
import dataAccess from "../adapters/db.client";
import gitService from "../builds/git.service";
import imagePullService from "../deployments/image-pull.service";
import { exposedPort } from "../projects/quick-source.utils";
import appService from "./app.service";

type GitSource = Parameters<typeof gitService.readFile>[0];

/** The Dockerfile a build of the App reads; none for a build that detects the language, which gets `PORT`. */
function dockerfileOf(app: Pick<App, "buildMethod" | "dockerfilePath" | "rootDirectory">) {
    if (app.buildMethod === "DOCKERFILE") return app.dockerfilePath || "./Dockerfile";
    if (app.buildMethod === "AUTOMATIC") return path.posix.join(app.rootDirectory || ".", "Dockerfile");
    return undefined;
}

/**
 * An App added empty starts on port 80. Until it first deploys, and while that port is the only one, its source
 * decides the port, as for an App added from a repository or an image: the first port its Dockerfile's final stage
 * or its image exposes. Reading either is best effort; the source is saved whatever it finds.
 */
class ExposedPortService {
    async adoptFromDockerfile(app: App, source: GitSource) {
        const dockerfile = dockerfileOf(app);
        const current = dockerfile && (await this.startingPort(app.id));
        if (!current) return;
        const content = await gitService.readFile(source, dockerfile).catch(() => undefined);
        await this.adopt(current, content === undefined ? undefined : exposedPort(content));
    }

    async adoptFromImage(organizationId: string, app: App) {
        const current = app.containerImageSource && (await this.startingPort(app.id));
        if (!current || !app.containerImageSource) return;
        const inspected = await imagePullService
            .inspect(organizationId, app.containerImageSource, app.containerRegistryConnectionId)
            .catch(() => undefined);
        await this.adopt(current, inspected?.ports[0]);
    }

    private async startingPort(appId: string) {
        const [ports, deployments] = await Promise.all([
            dataAccess.client.appPort.findMany({ where: { appId } }),
            dataAccess.client.appDeployment.count({ where: { appId } }),
        ]);
        const [only] = ports;
        const starting = deployments === 0 && ports.length === 1 && only?.port === 80 && only.protocol === "TCP";
        return starting ? only : undefined;
    }

    private async adopt(current: AppPort, port: number | undefined) {
        if (port === undefined || port === current.port) return;
        await appService.savePort({ id: current.id, appId: current.appId, port });
    }
}

const exposedPortService = new ExposedPortService();
export default exposedPortService;
