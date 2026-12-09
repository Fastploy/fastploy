import type { VariableRequest } from "@prisma/client";
import { ServiceException } from "@/shared/model/service.exception.model";
import type { VariableRequestCreateModel, VariableRequestStatusModel } from "@/shared/model/variable-request.model";
import dataAccess from "../adapters/db.client";
import environmentService from "../projects/environment.service";
import environmentPreviewService from "../stacks/file/environment-preview.service";
import { configuredPublicOrigin } from "../utils/public-origin.utils";
import appVariablesService from "./app-variables.service";

const LIFETIME_MS = 60 * 60 * 1000;

type ParsedRequest = Omit<VariableRequestCreateModel, "preview"> & { preview: boolean };

/**
 * The requester never sees the values: a person enters them on a dashboard page, and the requester only learns which
 * names are set.
 */
class VariableRequestService {
    async create(organizationId: string, requestedByUserId: string, input: ParsedRequest) {
        const target = await this.target(organizationId, input);
        const request = await dataAccess.client.variableRequest.create({
            data: {
                organizationId,
                appId: target.appId,
                environmentId: target.environmentId,
                preview: input.preview,
                names: [...new Set(input.names)],
                note: input.note || null,
                requestedByUserId,
                expiresAt: new Date(Date.now() + LIFETIME_MS),
            },
        });
        return this.statusOf(request);
    }

    async target(organizationId: string, input: Pick<ParsedRequest, "appId" | "environmentId">) {
        if (input.appId) {
            const app = await dataAccess.client.app.findFirst({
                where: { id: input.appId, project: { organizationId } },
                select: { id: true, environmentId: true, projectId: true },
            });
            if (!app) throw new ServiceException("App not found.");
            return { appId: app.id, environmentId: app.environmentId, projectId: app.projectId };
        }
        const environment = await dataAccess.client.environment.findFirst({
            where: { id: input.environmentId, organizationId },
            select: { id: true, projectId: true },
        });
        if (!environment) throw new ServiceException("Environment not found.");
        return { appId: null, environmentId: environment.id, projectId: environment.projectId };
    }

    async get(organizationId: string, id: string) {
        const request = await dataAccess.client.variableRequest.findFirst({
            where: { id, organizationId },
            include: {
                app: { select: { name: true } },
                environment: { select: { name: true, project: { select: { name: true } } } },
                requestedBy: { select: { email: true } },
            },
        });
        if (!request) throw new ServiceException("Variable request not found.");
        return request;
    }

    async status(organizationId: string, id: string) {
        return this.statusOf(await this.get(organizationId, id));
    }

    /** Empty values are skipped, so a person may set some now. */
    async fulfill(organizationId: string, id: string, values: Record<string, string>) {
        const request = await this.get(organizationId, id);
        if (request.completedAt) throw new ServiceException("These variables were already set.");
        if (request.expiresAt < new Date()) throw new ServiceException("This request expired. Ask for a new link.");
        const requested = new Set(request.names);
        const unknown = Object.keys(values).filter((name) => !requested.has(name));
        if (unknown.length) throw new ServiceException(`These names were not requested: ${unknown.join(", ")}.`);
        const entered = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== ""));
        if (Object.keys(entered).length === 0) throw new ServiceException("Enter at least one value.");
        if (request.appId) {
            await appVariablesService.setValues(request.appId, entered, request.preview ? "preview" : "app");
            if (request.preview) void environmentPreviewService.retryWaiting(request.appId);
        } else await environmentService.setSharedValues(organizationId, request.environmentId, entered);
        const status = await this.statusOf(request);
        if (status.set.length < status.names.length) return status;
        const completed = await dataAccess.client.variableRequest.update({
            where: { id },
            data: { completedAt: new Date() },
        });
        return this.statusOf(completed);
    }

    private async statusOf(request: VariableRequest): Promise<VariableRequestStatusModel> {
        const present = new Set(
            request.appId
                ? (await appVariablesService.getViews(request.appId, false))[request.preview ? "preview" : "app"].names
                : await environmentService.getSharedVariableNames(request.organizationId, request.environmentId),
        );
        return {
            id: request.id,
            url: `${configuredPublicOrigin() ?? ""}/variable-requests/${request.id}`,
            names: request.names,
            set: request.names.filter((name) => present.has(name)),
            expiresAt: request.expiresAt,
            completedAt: request.completedAt,
            expired: !request.completedAt && request.expiresAt < new Date(),
        };
    }
}

const variableRequestService = new VariableRequestService();
export default variableRequestService;
