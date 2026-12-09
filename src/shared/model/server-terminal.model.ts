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

export const terminalInputZodModel = z.string().max(64 * 1024);
export const terminalResizeZodModel = z.object({
    cols: z.number().int().min(1).max(1000),
    rows: z.number().int().min(1).max(1000),
});
