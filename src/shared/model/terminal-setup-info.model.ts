import * as z from "zod";

export const terminalSetupInfoZodModel = z.object({
    replicaId: z.string().min(1),
    /** The terminal's size when it opens; later sizes come on its resize event. */
    columns: z.number().int().min(1).max(1000).optional(),
    rows: z.number().int().min(1).max(1000).optional(),
    terminalType: z.enum(["sh", "bash"]).default("bash").nullish(),
    terminalSessionKey: z.string().nullish(),
});

export type TerminalSetupInfoModel = z.infer<typeof terminalSetupInfoZodModel>;
