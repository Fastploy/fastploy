import { describe, expect, it } from "vitest";
import { artifactResponse } from "./artifact-response.utils";

describe("artifactResponse", () => {
    const binary = Buffer.from("secure-artifact");

    it("serves a complete no-store artifact", async () => {
        const response = artifactResponse(new Request("https://fastploy.test/artifact"), binary, "agent", "sha");
        expect(response.status).toBe(200);
        expect(response.headers.get("accept-ranges")).toBe("bytes");
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.text()).toBe("secure-artifact");
    });

    it("serves only the authorized resume range", async () => {
        const response = artifactResponse(
            new Request("https://fastploy.test/artifact", { headers: { Range: "bytes=7-" } }),
            binary,
            "agent",
            "sha",
        );
        expect(response.status).toBe(206);
        expect(response.headers.get("content-range")).toBe("bytes 7-14/15");
        expect(await response.text()).toBe("artifact");
    });

    it("rejects malformed and out-of-bounds ranges", () => {
        for (const range of ["bytes=1-2", "bytes=999-", "bytes=-2", "bytes=1-,3-"]) {
            const response = artifactResponse(
                new Request("https://fastploy.test/artifact", { headers: { Range: range } }),
                binary,
                "agent",
                "sha",
            );
            expect(response.status).toBe(416);
            expect(response.headers.get("content-range")).toBe("bytes */15");
        }
    });
});
