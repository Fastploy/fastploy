import {
    managedExtensionName,
    OFFERED_POSTGRES_EXTENSIONS,
    POSTGRES_EXTENSION_COMMENTS,
    type PostgresExtensionModel,
    postgresExtensionLabel,
} from "@/shared/model/postgres-database.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { catalogExtensionOf, withRequiredExtensions } from "@/shared/postgres/postgres-catalog";
import dataAccess from "../adapters/db.client";
import appDeploymentService from "../deployments/app-deployment.service";

/** The catalog extensions whose images these need. */
export const catalogNamesOf = (names: string[]) =>
    withRequiredExtensions(names.flatMap((name) => catalogExtensionOf(name)?.name ?? []));

/**
 * The extensions a PostgreSQL App starts with, chosen while it has never run: the first deploy mounts their images,
 * and the worker creates them once the database answers.
 */
class PlannedExtensionService {
    /** A database that ran keeps its newest accepted rollout, stopped or not. */
    async neverRan(appId: string): Promise<boolean> {
        const ran = await dataAccess.client.rollout.findFirst({
            where: { appId, acceptedAt: { not: null } },
            select: { id: true },
        });
        return !ran;
    }

    /** What Fastploy's PostgreSQL offers, each with whether the database starts with it, by choice or by its file. */
    async list(appId: string): Promise<PostgresExtensionModel[]> {
        const [chosen, listed] = await Promise.all([this.waiting(appId), this.listedInFile(appId)]);
        return OFFERED_POSTGRES_EXTENSIONS.map((name) => ({
            name,
            defaultVersion: "",
            comment: POSTGRES_EXTENSION_COMMENTS[name],
            planned: chosen.has(name) || listed.includes(name),
        })).sort((a, b) => a.name.localeCompare(b.name));
    }

    async choose(appId: string, name: string): Promise<void> {
        if (!OFFERED_POSTGRES_EXTENSIONS.includes(name))
            throw new ServiceException(`Fastploy's PostgreSQL doesn't include ${postgresExtensionLabel(name)}.`);
        await this.change(appId, () =>
            dataAccess.client.plannedPostgresExtension.upsert({
                where: { appId_name: { appId, name } },
                create: { appId, name },
                update: {},
            }),
        );
    }

    async leaveOut(appId: string, name: string): Promise<void> {
        await this.change(appId, () => this.settle(appId, name));
    }

    /** The ones chosen and not created yet, each with why its last try failed. */
    async waiting(appId: string): Promise<Map<string, string | null>> {
        const rows = await dataAccess.client.plannedPostgresExtension.findMany({
            where: { appId },
            select: { name: true, problem: true },
        });
        return new Map(rows.map(({ name, problem }) => [name, problem]));
    }

    /** It was created, or nobody wants it any more. */
    async settle(appId: string, name: string): Promise<void> {
        await dataAccess.client.plannedPostgresExtension.deleteMany({ where: { appId, name } });
    }

    /** The App's mounted images follow the choice, under its lock, so two choices at once both count. */
    private async change(appId: string, write: () => Promise<unknown>) {
        await appDeploymentService.withMutableApp(appId, async () => {
            await write();
            const [chosen, listed] = await Promise.all([this.waiting(appId), this.listedInFile(appId)]);
            await dataAccess.client.app.update({
                where: { id: appId },
                data: { postgresExtensions: catalogNamesOf([...chosen.keys(), ...listed]) },
            });
        });
    }

    private async listedInFile(appId: string): Promise<string[]> {
        const members = await dataAccess.client.stackMember.findMany({
            where: { appId, stack: { configurationMode: "FILE" } },
            select: { managedFields: true },
        });
        return members.flatMap(({ managedFields }) =>
            (JSON.parse(managedFields) as string[]).flatMap((field) => managedExtensionName(field) ?? []),
        );
    }
}

const plannedExtensionService = new PlannedExtensionService();
export default plannedExtensionService;
