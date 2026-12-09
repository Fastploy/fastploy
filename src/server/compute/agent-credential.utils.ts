import { UUID_PATTERN as COMPUTE_ID, createCredentialHasher } from "./credential-hash.utils";

const SECRET = /^[a-f0-9]{64}$/;
const PREFIX = "fastploy-agent-credential:";

export const AgentCredentialUtils = {
    parse(rawCredential: string): { computeId: string; secret: string } | undefined {
        const separator = rawCredential.indexOf(".");
        if (separator === -1 || rawCredential.indexOf(".", separator + 1) !== -1) return undefined;
        const computeId = rawCredential.slice(0, separator).toLowerCase();
        const secret = rawCredential.slice(separator + 1);
        if (!COMPUTE_ID.test(computeId) || !SECRET.test(secret)) return undefined;
        return { computeId, secret };
    },

    ...createCredentialHasher(PREFIX),
};
