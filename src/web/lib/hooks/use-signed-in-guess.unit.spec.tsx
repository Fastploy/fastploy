import { renderHook, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { useSignedIn } from "@/web/lib/app-providers";
import { useSignedInGuess } from "./use-signed-in-guess";

const prefs = vi.hoisted(() => ({ remembered: [] as [string, string, number | undefined][] }));
vi.mock("@/web/lib/utils/browser-prefs.utils", async (original) => {
    const actual = await original<typeof import("@/web/lib/utils/browser-prefs.utils")>();
    return {
        ...actual,
        rememberPref: (name: string, value: string, maxAge?: number) => {
            prefs.remembered.push([name, value, maxAge]);
            actual.rememberPref(name, value, maxAge);
        },
    };
});

function guessWith(answer: unknown) {
    const api = createTestApi();
    api.answer(appContracts.getMe, answer);
    return renderHook(() => useSignedInGuess(useSignedIn()), { wrapper: api.wrapper });
}

describe("useSignedInGuess", () => {
    beforeEach(() => {
        prefs.remembered = [];
        // biome-ignore lint/suspicious/noDocumentCookie: clearing the hint under test.
        document.cookie = "fp-signed-in=; path=/; max-age=0";
    });

    it("remembers a visitor only on a 401, for thirty days", async () => {
        guessWith(new ApiProblem(401, {}));
        await waitFor(() => expect(prefs.remembered).toEqual([["fp-signed-in", "0", 30 * 24 * 60 * 60]]));
    });

    it("keeps the last guess when /me fails for another reason", async () => {
        // biome-ignore lint/suspicious/noDocumentCookie: the hint from an earlier visit.
        document.cookie = "fp-signed-in=1; path=/";
        const { result } = guessWith(new ApiProblem(503, {}));
        // The frame keeps the signed-in guess until /me answers, and the error writes nothing.
        expect(result.current).toBe(true);
        await waitFor(() => expect(result.current).toBe(false));
        expect(prefs.remembered).toEqual([]);
        expect(document.cookie).toContain("fp-signed-in=1");
    });
});
