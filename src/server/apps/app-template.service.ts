import type { Prisma } from "@prisma/client";
import type { AppExecutionModel, AppExtendedSaveModel } from "@/shared/model/app-extended.model";
import type {
    AppTemplateContentModel,
    AppTemplateInputSettingsModel,
    AppTemplateModel,
} from "@/shared/model/app-template.model";
import type { DatabaseSize } from "@/shared/model/database-size.model";
import type { DatabaseTemplateInfoModel } from "@/shared/model/database-template-info.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { allTemplates, databaseTemplates } from "@/shared/templates/all.templates";
import { defaultDatabaseSize } from "@/shared/templates/database-versions";
import dataAccess from "../adapters/db.client";
import placementService from "../runtime/placement.service";
import { postCreateTemplateFunctions } from "../templates/template-builders";
import appService from "./app.service";
import { AppTemplateUtils, withVersion } from "./app-template.utils";

/** A template writes up to three Apps with their Volumes, ports and files, which a busy database needs more than five seconds for. */
const TEMPLATE_TRANSACTION = { timeout: 30_000 };

/** What a server-side caller sizes a new database with; what it leaves out keeps the template's. */
type DatabaseSizeChoice = Partial<DatabaseSize>;

/** Sizes a template of one database: its data Volume, and the CPU and memory it reserves. */
function applySize(content: AppTemplateContentModel, size: DatabaseSizeChoice) {
    const [dataVolume] = content.appVolumes;
    if (dataVolume && size.volumeSize !== undefined) dataVolume.size = size.volumeSize;
    if (size.cpuReservation !== undefined) content.appModel.cpuReservation = size.cpuReservation;
    if (size.memoryReservation !== undefined) content.appModel.memoryReservation = size.memoryReservation;
}

/** Accepting only declared inputs. */
function applySubmittedTemplate(trusted: AppTemplateContentModel, submitted: AppTemplateContentModel) {
    const name = submitted.appModel.name;
    if (typeof name !== "string" || !name.trim()) throw new ServiceException("App name is required.");
    trusted.appModel.name = name;
    const seen = new Set<string>();
    for (const input of submitted.inputSettings) {
        const declared = trusted.inputSettings.find(
            (entry) => entry.key === input.key && entry.isEnvVar === input.isEnvVar,
        );
        if (
            !declared ||
            seen.has(input.key) ||
            typeof input.value !== typeof declared.value ||
            !["string", "number", "boolean"].includes(typeof input.value)
        ) {
            throw new ServiceException("Invalid template input.");
        }
        seen.add(input.key);
        declared.value = input.value;
    }
}

class AppTemplateService {
    /** One database from its engine's template, under its own name, on the version and size it names. */
    async createDatabase(
        projectId: string,
        environmentId: string,
        database: { appType: string; name?: string; version?: string; size?: DatabaseSizeChoice; serverName?: string },
    ): Promise<string> {
        const template = databaseTemplates.find(({ templates }) => templates[0]?.appModel.appType === database.appType);
        if (!template) throw new ServiceException(`Fastploy has no template for ${database.appType}.`);
        const submitted = withVersion(structuredClone(template), database.version);
        const [first] = submitted.templates;
        if (database.name && first) first.appModel.name = database.name;
        // The caller holds the size to its own bounds: fastploy.yaml to its schema, the REST API to the dashboard's.
        const [appId] = await this.createAppFromTemplate(projectId, environmentId, submitted, {
            size: database.size,
            serverId:
                database.serverName && (await placementService.databaseServerNamed(environmentId, database.serverName)),
        });
        if (!appId) throw new ServiceException(`Fastploy could not create the ${template.name} database.`);
        return appId;
    }

    /** Only a submitted template's name and inputs are trusted; its size comes from the caller. */
    async createAppFromTemplate(
        projectId: string,
        environmentId: string,
        template: AppTemplateModel,
        options: { size?: DatabaseSizeChoice; serverId?: string } = {},
    ) {
        const canonicalTemplate = allTemplates.find((x) => x.name === template.name);
        if (!canonicalTemplate) {
            throw new ServiceException(`Template with name '${template.name}' not found.`);
        }

        const trustedTemplate = structuredClone(canonicalTemplate);
        if (template.templates.length !== trustedTemplate.templates.length) {
            throw new ServiceException("Template contents do not match the selected template.");
        }
        const [only] = trustedTemplate.templates;
        // A database reserves its template's size unless the caller chose its own, whichever surface created it.
        const size = { ...(canonicalTemplate.reservation && defaultDatabaseSize(canonicalTemplate)), ...options.size };
        if (only && trustedTemplate.templates.length === 1) applySize(only, size);
        for (const [index, tmpl] of trustedTemplate.templates.entries())
            applySubmittedTemplate(tmpl, template.templates[index]);

        return await dataAccess.client.$transaction(async (tx) => {
            if (options.serverId) await placementService.assertDatabaseServer(tx, environmentId, options.serverId);
            let databaseInfo: DatabaseTemplateInfoModel | undefined;

            const createdTemplates: AppExecutionModel[] = [];

            for (const tmpl of trustedTemplate.templates) {
                const createdAppId = await this.createAppFromTemplateContent(
                    projectId,
                    environmentId,
                    tmpl,
                    tmpl.inputSettings,
                    {
                        iconSource: canonicalTemplate.iconName,
                        templateName: canonicalTemplate.name,
                        ...(tmpl.appModel.appType !== "APP" && { chosenServerId: options.serverId }),
                    },
                    tx,
                );
                let extendedApp = await appService.getExtendedForSnapshot(createdAppId, tx);
                const variables = JSON.stringify(extendedApp.variables);
                if (databaseInfo)
                    AppTemplateUtils.replacePlaceholdersInEnvVariablesWithDatabaseInfo(extendedApp, databaseInfo);
                AppTemplateUtils.referToSelf(extendedApp);
                if (JSON.stringify(extendedApp.variables) !== variables) {
                    await appService.save({ id: createdAppId, variables: extendedApp.variables }, false, tx);
                    extendedApp = await appService.getExtendedForSnapshot(createdAppId, tx);
                }
                if (extendedApp.appType !== "APP") {
                    databaseInfo = AppTemplateUtils.getDatabaseModelFromApp(extendedApp);
                }
                createdTemplates.push(extendedApp);
            }

            const postFunctionForTempalte = postCreateTemplateFunctions.get(template.name);
            if (postFunctionForTempalte) {
                const created = new Map(createdTemplates.map((app) => [app.id, structuredClone(app)]));
                const updatedApps = await postFunctionForTempalte(createdTemplates);
                for (const app of updatedApps) {
                    // The interactive transaction is a single connection that cannot run queries side by side.
                    await this.saveChanges(app, created.get(app.id as string), tx);
                }
            }
            return createdTemplates.map(({ id }) => id);
        }, TEMPLATE_TRANSACTION);
    }

    /**
     * A post-create function may not add or grow a Volume: placement finds room for the template's own when the App
     * first runs.
     */
    private async saveChanges(
        app: AppExtendedSaveModel,
        created: AppExecutionModel | undefined,
        tx: Prisma.TransactionClient,
    ) {
        if (!created) throw new ServiceException("A template's post-create step can only change the Apps it created.");
        const { fields, children } = AppTemplateUtils.changesOf(created, app);
        const sizes = new Map(created.appVolumes.map(({ id, size }) => [id, size]));
        if (children.appVolumes.some(({ id, size }) => size > (sizes.get(id ?? "") ?? 0)))
            throw new ServiceException(
                "A template's post-create step cannot add or grow a Volume. Declare it in the template.",
            );
        if (Object.keys(fields).length > 0) await appService.save({ ...fields, id: created.id }, false, tx);
        await appService.saveAppChildren(children.appVolumes, created.id, (volume) =>
            appService.saveVolume(volume, tx),
        );
        await appService.saveAppChildren(children.appFileMounts, created.id, (fileMount) =>
            appService.saveFileMount(fileMount, tx),
        );
        await appService.saveAppChildren(children.appPorts, created.id, (port) => appService.savePort(port, tx));
        await appService.saveAppChildren(children.publicPorts, created.id, (exposure) =>
            appService.savePublicPort(exposure, tx),
        );
        await appService.saveAppChildren(children.appBasicAuths, created.id, (login) =>
            appService.saveBasicAuth(login, tx),
        );
    }

    private async createAppFromTemplateContent(
        projectId: string,
        environmentId: string,
        template: AppTemplateContentModel,
        inputValues: AppTemplateInputSettingsModel[],
        origin: { iconSource: string | null | undefined; templateName: string; chosenServerId?: string },
        tx: Prisma.TransactionClient,
    ) {
        const mappedApp = AppTemplateUtils.mapTemplateInputValuesToApp(template, inputValues);
        const createdApp = await appService.save(
            {
                ...mappedApp,
                projectId,
                environmentId,
                ...origin,
            },
            false,
            tx,
        );

        await appService.saveAppChildren(template.appVolumes, createdApp.id, (volume) =>
            appService.saveVolume(volume, tx),
        );
        await appService.saveAppChildren(template.appFileMounts, createdApp.id, (fileMount) =>
            appService.saveFileMount(fileMount, tx),
        );
        await appService.saveAppChildren(template.appPorts, createdApp.id, (port) => appService.savePort(port, tx));

        return createdApp.id;
    }
}

const appTermplateService = new AppTemplateService();
export default appTermplateService;
