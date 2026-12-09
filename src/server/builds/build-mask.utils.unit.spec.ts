import { maskableValues, maskValues } from "./build-mask.utils";

describe("build log masking", () => {
    it("hides each long enough line of every value, the longest first", () => {
        const values = maskableValues([
            "sk-live-1234567890",
            "sk-live-1234",
            "short",
            "-----BEGIN KEY-----\nAAAABBBBCCCC\nEND",
        ]);

        expect(values).toEqual(["-----BEGIN KEY-----", "sk-live-1234567890", "sk-live-1234", "AAAABBBBCCCC"]);
        expect(maskValues("token=sk-live-1234567890 and sk-live-1234 short\nAAAABBBBCCCC\n", values)).toBe(
            "token=*** and *** short\n***\n",
        );
    });

    it("leaves a log alone when the build reads no variables", () => {
        expect(maskValues("npm ci\n", maskableValues([]))).toBe("npm ci\n");
    });
});
