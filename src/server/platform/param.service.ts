import type { Parameter, Prisma } from "@prisma/client";
import dataAccess from "../adapters/db.client";

export class ParamService {
    static readonly REGISTRY_SOTRAGE_LOCATION = "registryStorageLocation";
    static readonly BUILD_MEMORY_LIMIT = "buildMemoryLimit";
    static readonly BUILD_MEMORY_RESERVATION = "buildMemoryReservation";
    static readonly BUILD_CPU_LIMIT = "buildCpuLimit";
    static readonly BUILD_CPU_RESERVATION = "buildCpuReservation";
    static readonly BUILD_SERVER = "buildServer";
    static readonly API_OPEN_API_SPEC_ENABLED = "apiOpenApiSpecEnabled";

    async getOrUndefined(name: string) {
        return await dataAccess.client.parameter.findUnique({ where: { name } });
    }

    async getBoolean(name: string, defaultValue?: boolean) {
        const param = await this.getOrUndefined(name);
        if (param) {
            return param.value === "true";
        }
        return defaultValue;
    }

    async getString(name: string, defaultValue?: string) {
        const param = await this.getOrUndefined(name);
        if (param) {
            return param.value;
        }
        return defaultValue;
    }

    async getNumber(name: string, defaultValue?: number) {
        const param = await this.getOrUndefined(name);
        if (param) {
            return Number(param.value);
        }
        return defaultValue;
    }

    async save(item: Prisma.ParameterUncheckedCreateInput | Prisma.ParameterUncheckedUpdateInput): Promise<Parameter> {
        return dataAccess.client.parameter.upsert({
            where: { name: item.name as string },
            create: item as Prisma.ParameterUncheckedCreateInput,
            update: { value: item.value } as Prisma.ParameterUncheckedUpdateInput,
        });
    }
}

const paramService = new ParamService();
export default paramService;
