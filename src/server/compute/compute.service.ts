import type { Compute, Prisma } from "@prisma/client";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { liveChanges } from "../utils/live-changes.utils";

class ComputeService {
    async getAllForOrganization(organizationId: string): Promise<Omit<Compute, "agentCredentialHash">[]> {
        // Read from the database, never a cache, so a stale entry can never resurrect a deleted or newly connected
        // Compute.
        return dataAccess.client.compute.findMany({
            where: { organizationId },
            omit: { agentCredentialHash: true },
            orderBy: { createdAt: "asc" },
        });
    }

    async getByIdForOrganization(organizationId: string, computeId: string): Promise<Compute | null> {
        return dataAccess.client.compute.findFirst({
            where: { id: computeId, organizationId },
        });
    }

    async requireForOrganization(organizationId: string, computeId: string): Promise<void> {
        const compute = await this.getByIdForOrganization(organizationId, computeId);
        if (!compute) throw new ServiceException("Compute not found.");
    }

    async getByIdSystem(computeId: string): Promise<Compute> {
        return dataAccess.client.compute.findUniqueOrThrow({ where: { id: computeId } });
    }

    async getComputeForEnvironment(environmentId: string): Promise<Compute> {
        const environment = await dataAccess.client.environment.findUniqueOrThrow({
            where: { id: environmentId },
            include: { compute: true },
        });
        return environment.compute;
    }

    async create(organizationId: string, name: string): Promise<Compute> {
        try {
            return await dataAccess.client.compute.create({
                data: { organizationId, name, generation: 2, status: "CONNECTING" },
            });
        } finally {
            liveChanges.publish({ topic: "organization", id: organizationId, kind: "computes" });
        }
    }

    async updateStatus(computeId: string, status: "CONNECTING" | "READY" | "UNREACHABLE"): Promise<void> {
        await this.getByIdSystem(computeId);
        try {
            await dataAccess.client.compute.update({ where: { id: computeId }, data: { status } });
        } finally {
            liveChanges.publish({ topic: "compute", id: computeId });
        }
    }

    /** A decommissioning Compute keeps that status: a probe or session that answers late never takes it back. */
    async updateStatusSystem(computeId: string, status: "CONNECTING" | "READY" | "UNREACHABLE"): Promise<void> {
        await dataAccess.client.compute.updateMany({
            where: { id: computeId, status: { not: "DECOMMISSIONING" } },
            data: { status },
        });
    }

    async save(input: Prisma.ComputeUncheckedCreateInput | Prisma.ComputeUncheckedUpdateInput): Promise<Compute> {
        const organizationId = input.organizationId as string;
        try {
            if (input.id) {
                return await dataAccess.client.compute.update({ where: { id: input.id as string }, data: input });
            }
            return await dataAccess.client.compute.create({ data: input as Prisma.ComputeUncheckedCreateInput });
        } finally {
            liveChanges.publish({ topic: "organization", id: organizationId, kind: "computes" });
        }
    }
}

const computeService = new ComputeService();
export default computeService;
