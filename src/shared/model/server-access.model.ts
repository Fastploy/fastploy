import * as z from "zod";
import type { ServerSignIn, ServerSshKey } from "./server-security-report.model";

/** Who can get into each Server and who did: its recent sign-ins and SSH keys, from its latest report. */
export type ServerAccessView = {
    servers: ServerAccessServer[];
    /** Each key once, with every Server and account that accepts it. */
    keys: SshKeyGroup[];
    removals: SshKeyRemovalView[];
};

export type ServerAccessServer = {
    nodeId: string;
    name: string;
    /** UPDATE_AGENT: the Server reported, but its Agent is too old to list sign-ins and keys. */
    status: "REPORTED" | "WAITING" | "UPDATE_AGENT";
    signIns: ServerSignIn[];
    /** Why the list may be incomplete, in words, or null when every record was read. */
    signInGap: string | null;
    malformedKeyLines: number;
    keysTruncated: boolean;
};

export type SshKeyGroup = {
    fingerprint: string;
    type: string;
    comments: string[];
    uses: (Pick<ServerSshKey, "account" | "file" | "from" | "command"> & { nodeId: string; serverName: string })[];
};

export type SshKeyRemovalView = {
    id: string;
    serverName: string;
    account: string;
    fingerprint: string;
    state: "PENDING" | "SUCCEEDED" | "FAILED" | "EXPIRED";
    error: string | null;
    requestedByEmail: string;
    createdAt: string;
};

export const removeSshKeyZodModel = z.object({
    nodeId: z.string().min(1),
    account: z.string().min(1).max(256),
    fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/, "Not a SHA256 key fingerprint"),
    /** The account name, typed again. */
    confirmation: z.string(),
    code: z
        .string()
        .trim()
        .regex(/^\d{6}$/, "Enter the 6-digit code"),
});
