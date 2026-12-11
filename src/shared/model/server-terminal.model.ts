import * as z from "zod";

export const openServerTerminalZodModel = z.object({
    reason: z.string().trim().min(8, "Give a reason of at least 8 characters.").max(500),
    code: z.string().regex(/^\d{6}$/, "Enter the 6-digit code from your authenticator app."),
});

export type OpenServerTerminalModel = z.infer<typeof openServerTerminalZodModel>;

export type ServerTerminalSessionView = {
    id: string;
    serverName: string;
    userEmail: string;
    reason: string;
    state: "PENDING" | "ACTIVE" | "ENDED";
    endReason: string | null;
    createdAt: string;
    startedAt: string | null;
    endedAt: string | null;
    hasRecording: boolean;
    recordingTruncated: boolean;
};

export type ServerTerminalView = {
    enabled: boolean;
    /** The Servers whose Agent can open a terminal. */
    servers: { id: string; name: string }[];
    sessions: ServerTerminalSessionView[];
};

/** In UTF-8 always less than the 64 KiB the Agent reads as one frame. */
const MAX_INPUT_LENGTH = 16 * 1024;
export const terminalInputZodModel = z.string().max(MAX_INPUT_LENGTH);

/** A paste of any size as inputs `terminalInputZodModel` takes, never cut inside a character. */
export function terminalInputParts(data: string): string[] {
    return data.match(/[\s\S]{1,8192}/gu) ?? [];
}

export const terminalResizeZodModel = z.object({
    cols: z.number().int().min(1).max(1000),
    rows: z.number().int().min(1).max(1000),
});
