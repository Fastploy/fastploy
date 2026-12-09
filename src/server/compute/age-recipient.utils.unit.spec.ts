import { protocolV1Fixture } from "@/__tests__/agent-protocol.utils";
import { AgeRecipientUtils } from "./age-recipient.utils";

type Vectors = { identity: { sealingKey: string } };
const { sealingKey } = protocolV1Fixture<Vectors>("vectors/signatures.json").identity;

describe("AgeRecipientUtils", () => {
    it("encodes an X25519 public key as age-keygen prints its recipient", () => {
        const publicKey = Buffer.from("57db4b359f23ae5e146e4e2512056704722506348c150c14753d0c933d04d421", "hex");
        expect(AgeRecipientUtils.encode(publicKey)).toBe(sealingKey);
    });

    it("accepts the recipients of protocol 1's fixtures", () => {
        const request = protocolV1Fixture<{ sealingKey: string }>("enroll.request.json");
        expect(AgeRecipientUtils.isValid(sealingKey)).toBe(true);
        expect(AgeRecipientUtils.isValid(request.sealingKey)).toBe(true);
    });

    it("refuses a recipient with a wrong checksum, another prefix, or another length", () => {
        const flipped = `${sealingKey.slice(0, -1)}${sealingKey.endsWith("q") ? "p" : "q"}`;
        for (const recipient of [
            flipped,
            sealingKey.replace("age1", "agf1"),
            sealingKey.toUpperCase(),
            sealingKey.slice(0, -1),
            `age1${"q".repeat(58)}`,
        ]) {
            expect(AgeRecipientUtils.isValid(recipient), recipient).toBe(false);
        }
    });
});
