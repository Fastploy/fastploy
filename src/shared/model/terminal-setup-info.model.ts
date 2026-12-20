import * as z from "zod";

export const terminalSetupInfoZodModel = z.object({
    replicaId: z.string().min(1),
    /** The terminal's size when it opens; later sizes come on its resize event. */
    columns: z.number().int().min(1).max(1000).optional(),
    rows: z.number().int().min(1).max(1000).optional(),
    terminalSessionKey: z.string().nullish(),
});

export type TerminalSetupInfoModel = z.infer<typeof terminalSetupInfoZodModel>;

/** In UTF-8 always less than the 64 KiB the Agent reads as one frame. */
const MAX_INPUT_LENGTH = 16 * 1024;
export const terminalInputZodModel = z.string().max(MAX_INPUT_LENGTH);

/** A paste of any size as inputs `terminalInputZodModel` takes, never cut inside a character. */
export function terminalInputParts(data: string): string[] {
    return data.match(/[\s\S]{1,8192}/gu) ?? [];
}
