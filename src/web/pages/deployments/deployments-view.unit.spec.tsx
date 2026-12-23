import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";

vi.mock("./deployments-list", () => ({ default: () => <p>History list</p> }));
vi.mock("../builds/builds-table", () => ({ default: () => <p>Builds list</p> }));

import DeploymentsView from "./deployments-view";

afterEach(cleanup);

function renderView(url: string) {
    const api = createTestApi();
    api.answer(appContracts.listProjectNames, { projects: [], computes: [] });
    const routing = createTestRouter(url);
    const preload = vi.spyOn(routing.router, "preloadRoute").mockResolvedValue(undefined);
    const wrapper = ({ children }: { children: ReactNode }) => (
        <routing.wrapper>
            <api.wrapper>{children}</api.wrapper>
        </routing.wrapper>
    );
    render(<DeploymentsView />, { wrapper });
    return preload;
}

it("starts the Builds' reads as the pointer or focus reaches their switch, before it is pressed", async () => {
    const preload = renderView("/deployments?project=shop");
    const builds = await screen.findByRole("tab", { name: "Builds" });
    fireEvent.pointerEnter(builds);
    expect(preload).toHaveBeenLastCalledWith({ to: "/deployments", href: "/deployments?project=shop&view=builds" });
    fireEvent.focus(screen.getByRole("tab", { name: "History" }));
    expect(preload).toHaveBeenLastCalledWith({ to: "/deployments", href: "/deployments?project=shop&view=history" });
    expect(screen.getByText("History list")).toBeTruthy();
});
