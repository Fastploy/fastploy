import type { ComputeSetting } from "@prisma/client";
import dataAccess from "../adapters/db.client";

class ComputeSettingService {
    async getString(computeId: string, name: string, defaultValue = ""): Promise<string> {
        const setting = await dataAccess.client.computeSetting.findUnique({
            where: { computeId_name: { computeId, name } },
        });
        return setting?.value ?? defaultValue;
    }

    async getNumber(computeId: string, name: string, defaultValue: number): Promise<number> {
        const value = await this.getString(computeId, name, String(defaultValue));
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : defaultValue;
    }

    async getBoolean(computeId: string, name: string, defaultValue = false): Promise<boolean> {
        return (await this.getString(computeId, name, String(defaultValue))) === "true";
    }

    async save(computeId: string, name: string, value: string): Promise<ComputeSetting> {
        return dataAccess.client.computeSetting.upsert({
            where: { computeId_name: { computeId, name } },
            update: { value },
            create: { computeId, name, value },
        });
    }

    async delete(computeId: string, name: string): Promise<void> {
        await dataAccess.client.computeSetting.deleteMany({ where: { computeId, name } });
    }
}

const computeSettingService = new ComputeSettingService();
export default computeSettingService;
