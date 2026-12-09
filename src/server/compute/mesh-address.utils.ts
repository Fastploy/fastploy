import { createHash } from "node:crypto";

/** A Compute's /24 sits in 10.192.0.0/10: 64 values of the second octet, 256 of the third. */
const SLOTS = 0x3fff;
const HOSTS = 254;

export const MeshAddressUtils = {
    cidrFor(computeId: string, attempt: number) {
        const digest = createHash("sha256").update(`${computeId}:${attempt}`).digest();
        const index = digest.readUInt16BE(0) & SLOTS;
        return `10.${192 + Math.floor(index / 256)}.${index % 256}.0/24`;
    },

    firstFreeAddress(cidr: string, taken: readonly (string | null)[]) {
        const prefix = cidr.split(".").slice(0, 3).join(".");
        const used = new Set(taken);
        for (let host = 1; host <= HOSTS; host += 1) {
            const address = `${prefix}.${host}/24`;
            if (!used.has(address)) return address;
        }
        return undefined;
    },
};
