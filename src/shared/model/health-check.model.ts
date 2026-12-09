import * as z from "zod";
import { stringToNumber } from "@/shared/utils/zod.utils";

export const healthCheckZodModel = z
    .object({
        appId: z.string(),
        enabled: z.boolean(),
        probeType: z.enum(["HTTP", "TCP", "EXEC"]).default("HTTP"),
        path: z.string().optional(),
        httpPort: stringToNumber.pipe(z.number().int().min(1).max(65535)).optional(),
        scheme: z.enum(["HTTP", "HTTPS"]).optional(),
        headers: z
            .array(
                z.object({
                    name: z.string().min(1, "Name is required"),
                    value: z.string().min(1, "Value is required"),
                }),
            )
            .optional(),
        tcpPort: stringToNumber.pipe(z.number().int().min(1).max(65535)).optional(),
        execCommand: z.string().optional(),
        startPeriodSeconds: stringToNumber.pipe(z.number().int().min(0)).default(0),
        startIntervalSeconds: stringToNumber.pipe(z.number().int().min(1)).default(5),
        periodSeconds: stringToNumber.pipe(z.number().int().min(1)).default(15),
        timeoutSeconds: stringToNumber.pipe(z.number().int().min(1)).default(5),
        failureThreshold: stringToNumber.pipe(z.number().int().min(1)).default(3),
    })
    .superRefine((value, context) => {
        if (!value.enabled || value.probeType !== "EXEC") return;
        const issue = (message: string) => context.addIssue({ code: "custom", path: ["execCommand"], message });
        if (!value.execCommand?.trim()) return issue("Enter a command.");
        let command: unknown;
        try {
            command = JSON.parse(value.execCommand);
        } catch {
            return issue("Close the quotes in the command.");
        }
        if (!z.array(z.string()).min(1).safeParse(command).success || (Array.isArray(command) && !command[0]))
            issue("Enter a command.");
    });

export type HealthCheckModel = z.infer<typeof healthCheckZodModel>;
