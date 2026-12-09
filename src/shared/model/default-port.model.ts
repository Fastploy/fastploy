import * as z from "zod";
import { stringToNumber } from "@/shared/utils/zod.utils";

export const appPortZodModel = z.object({
    port: stringToNumber,
    protocol: z.enum(["TCP", "UDP"]).default("TCP"),
});

export type AppPortModel = z.infer<typeof appPortZodModel>;
