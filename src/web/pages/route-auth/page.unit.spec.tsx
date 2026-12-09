import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { domainContracts } from "@/shared/contracts/app/domains";
import RouteAuthPage from "./page";

const target = "https://staging.shop.test/orders";
const assign = vi.fn();

beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("location", { ...window.location, assign });
});
afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

async function page(answer: unknown, query: { app?: string; return?: string } = { app: "app-web", return: target }) {
    const api = createTestApi();
    api.answer(domainContracts.signInToRoute, answer);
    const Routing = createTestRouter(`/route-auth?${new URLSearchParams(query)}`).wrapper;
    await act(async () => {
        render(<RouteAuthPage />, {
            wrapper: ({ children }) => (
                <Routing>
                    <api.wrapper>{children}</api.wrapper>
                </Routing>
            ),
        });
    });
    return api;
}

it("sends people who are signed out to sign in, and back to the same team login", async () => {
    await page(new ApiProblem(401, {}));
    await waitFor(() =>
        expect(assign).toHaveBeenCalledWith(
            `/auth?callbackURL=${encodeURIComponent(`/route-auth?app=app-web&return=${encodeURIComponent(target)}`)}`,
        ),
    );
});

it("sends a member back to the App with the hand-off", async () => {
    const api = await page({ redirect: `${target}?fastploy_token=t` });
    await waitFor(() => expect(assign).toHaveBeenCalledWith(`${target}?fastploy_token=t`));
    expect(api.calls.map(({ body }) => body)).toEqual([{ appId: "app-web", return: target }]);
});

it("says why someone may not open the App, and sends nothing it was not given", async () => {
    const api = await page(new ApiProblem(403, { detail: "Only people who can see web in Fastploy can open it." }), {});
    expect(await screen.findByText("No access to this App")).toBeTruthy();
    expect(api.calls.map(({ body }) => body)).toEqual([{ appId: "", return: "" }]);
});
