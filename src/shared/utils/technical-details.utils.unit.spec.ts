import { fastployNotice, technicalDetailsOf } from "./technical-details.utils";

describe("fastployNotice", () => {
    it("puts the raw text after the first line on a Technical details line of its own", () => {
        const notice = fastployNotice("The Server couldn't download the image.\nmanifest unknown\n  not found ");
        expect(notice).toBe(
            "[Fastploy] The Server couldn't download the image.\n[Fastploy] Technical details: manifest unknown not found\n",
        );
        expect(notice.split("\n").map(technicalDetailsOf)).toEqual([
            undefined,
            "manifest unknown not found",
            undefined,
        ]);
    });

    it("writes one line when there is no raw text", () => {
        expect(fastployNotice("Preparing Volumes…")).toBe("[Fastploy] Preparing Volumes…\n");
        expect(fastployNotice("Waiting.\n  ")).toBe("[Fastploy] Waiting.\n");
    });
});
