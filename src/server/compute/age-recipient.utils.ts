/** The control plane checks every recipient it stores or hands on, so a Server never receives one it cannot seal to. */
const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const HRP = "age";

function polymod(values: number[]) {
    let checksum = 1;
    for (const value of values) {
        const top = checksum >>> 25;
        checksum = ((checksum & 0x1ffffff) << 5) ^ value;
        GENERATOR.forEach((generator, bit) => {
            if ((top >>> bit) & 1) checksum ^= generator;
        });
    }
    return checksum >>> 0;
}

const expandedHrp = [...HRP].map((c) => c.charCodeAt(0) >> 5).concat(0, ...[...HRP].map((c) => c.charCodeAt(0) & 31));

/** Undefined when padding is not zero, as BIP 173 requires. */
function regroup(data: number[], from: number, to: number, pad: boolean) {
    let accumulator = 0;
    let bits = 0;
    const out: number[] = [];
    for (const value of data) {
        accumulator = (accumulator << from) | value;
        bits += from;
        while (bits >= to) {
            bits -= to;
            out.push((accumulator >>> bits) & ((1 << to) - 1));
        }
    }
    if (pad && bits > 0) out.push((accumulator << (to - bits)) & ((1 << to) - 1));
    if (!pad && (bits >= from || (accumulator << (to - bits)) & ((1 << to) - 1))) return undefined;
    return out;
}

export const AgeRecipientUtils = {
    isValid(recipient: string): boolean {
        if (!/^age1[02-9ac-hj-np-z]{58}$/.test(recipient)) return false;
        const words = [...recipient.slice(4)].map((c) => CHARSET.indexOf(c));
        if (polymod([...expandedHrp, ...words]) !== 1) return false;
        return regroup(words.slice(0, -6), 5, 8, false)?.length === 32;
    },

    publicKey(recipient: string): Buffer {
        if (!this.isValid(recipient)) throw new Error("Not an age X25519 recipient.");
        const words = [...recipient.slice(4, -6)].map((c) => CHARSET.indexOf(c));
        return Buffer.from(regroup(words, 5, 8, false) ?? []);
    },

    encode(publicKey: Uint8Array): string {
        const words = regroup([...publicKey], 8, 5, true) ?? [];
        const checksum = polymod([...expandedHrp, ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
        const tail = [0, 1, 2, 3, 4, 5].map((index) => (checksum >>> (5 * (5 - index))) & 31);
        return `${HRP}1${[...words, ...tail].map((word) => CHARSET[word]).join("")}`;
    },
};
