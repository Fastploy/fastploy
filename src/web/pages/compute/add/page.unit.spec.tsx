import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi, testMe } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { computeContracts } from "@/shared/contracts/app/compute";
import { TooltipProvider } from "@/web/components/ui/tooltip";

vi.mock("@/web/components/breadcrumbs-setter", () => ({ default: () => null }));

import AddServerPage from "./page";

afterEach(cleanup);

const summary = (id: string, name: string, serverCount: number, status = "READY") => ({
    id,
    name,
    status,
    serverCount,
    projectCount: 1,
    environmentCount: 1,
    appCount: 3,
});

const setup = {
    computeId: "fsn",
    installerCommand: "curl -fsSL https://example.test/install.sh | sudo sh",
    setupCode: "FP-7HQ2",
};

function renderPage(computes: unknown[], url = "/compute/add", steps: unknown[] = []) {
    const api = createTestApi();
    api.answer(appContracts.getMe, testMe({ admin: true }));
    api.answer(computeContracts.listComputes, computes as never);
    api.answer(computeContracts.createServerSetup, setup);
    api.answer(computeContracts.createCompute, { ...setup, computeId: "new", computeName: "Production" });
    api.answer(computeContracts.getServerInstall, { steps, serverName: steps.length ? "fsn-4" : null } as never);
    const routing = createTestRouter(url);
    render(<AddServerPage />, {
        wrapper: ({ children }: { children: ReactNode }) => (
            <routing.wrapper>
                <api.wrapper>
                    <TooltipProvider>{children}</TooltipProvider>
                </api.wrapper>
            </routing.wrapper>
        ),
    });
    return api;
}

function chooseRuns(name: string) {
    fireEvent.click(screen.getByRole("combobox", { name: "What runs here" }));
    fireEvent.click(screen.getByRole("option", { name }));
}

beforeEach(() => {
    // Radix Select reads both, which jsdom lacks.
    Element.prototype.scrollIntoView = vi.fn();
    Element.prototype.hasPointerCapture = () => false;
});

describe("Add Server", () => {
    it("says what one more Server does to each Compute, and makes the command for the roles chosen", async () => {
        const api = renderPage([summary("fsn", "Falkenstein", 3), summary("rack", "Office rack", 1)]);
        expect(await screen.findByText("3 Servers → 4 · more room when a Server is lost")).toBeTruthy();
        expect(screen.getByText("1 Server → 2 · gains failover")).toBeTruthy();
        expect(screen.getByText("No Servers → 1 · no failover until a second Server")).toBeTruthy();
        expect(screen.getByText("for Apps · Databases · Web traffic on Compute Falkenstein")).toBeTruthy();

        chooseRuns("Builds");
        fireEvent.click(screen.getByRole("switch"));
        expect(screen.getByText("Runs builds and no Apps, and serves no web traffic.")).toBeTruthy();
        const disk = screen.getByText("with Builds").parentElement as HTMLElement;
        expect(disk.textContent).toBe(
            "at least 60 GiB free on an ext4 or XFS root disk, more on a larger diskwith Builds",
        );
        expect(screen.getByText("443, 51820")).toBeTruthy();
        // Without Web traffic, the internet needs no ports open to it.
        expect(screen.queryByText("10000–65535")).toBeNull();

        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Show command" })));
        expect(await screen.findByText(setup.installerCommand)).toBeTruthy();
        expect(screen.getByText("FP-7HQ2")).toBeTruthy();
        const call = api.calls.find(({ contract }) => contract === computeContracts.createServerSetup);
        expect(call).toMatchObject({ params: { computeId: "fsn" }, body: { roles: ["build"] } });
        expect(screen.getByText(/^Expires in/)).toBeTruthy();
    });

    it("refuses a Server with no role", async () => {
        renderPage([summary("fsn", "Falkenstein", 3)]);
        await screen.findByRole("combobox", { name: "What runs here" });
        chooseRuns("Nothing");
        fireEvent.click(screen.getByRole("switch"));
        expect(screen.getByText("Choose what runs here, Web traffic, or both.")).toBeTruthy();
        expect((screen.getByRole("button", { name: "Show command" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("opens on the Compute the link names", async () => {
        renderPage([summary("fsn", "Falkenstein", 3), summary("rack", "Office rack", 1)], "/compute/add?compute=rack");
        const rack = await screen.findByRole("radio", { name: /Office rack/ });
        expect((rack as HTMLInputElement).checked).toBe(true);
    });

    it("names the first Compute and starts its first Server, which joins with every role but Builds", async () => {
        const api = renderPage([]);
        expect(await screen.findByRole("heading", { name: "Add your first Server" })).toBeTruthy();
        fireEvent.change(screen.getByLabelText("Compute name"), { target: { value: "  " } });
        fireEvent.click(screen.getByRole("button", { name: "Show command" }));
        expect(screen.getByText("Enter a Compute name.")).toBeTruthy();
        fireEvent.change(screen.getByLabelText("Compute name"), { target: { value: "Production" } });
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Show command" })));
        expect(await screen.findByText(setup.installerCommand)).toBeTruthy();
        const call = api.calls.find(({ contract }) => contract === computeContracts.createCompute);
        expect(call).toMatchObject({ body: { name: "Production" } });
    });

    it("ticks the installer's steps and says when the Server is installed", async () => {
        renderPage([summary("fsn", "Falkenstein", 3)], "/compute/add", [
            { step: "preflight", state: "SUCCEEDED", detail: null },
            { step: "installed", state: "SUCCEEDED", detail: null },
        ]);
        await act(async () => fireEvent.click(await screen.findByRole("button", { name: "Show command" })));
        expect(await screen.findByText("fsn-4")).toBeTruthy();
        expect(screen.getByRole("link", { name: "Open Compute Falkenstein" }).getAttribute("href")).toBe(
            "/compute/fsn",
        );
    });

    it("says why the Server can't install, at the step that failed", async () => {
        renderPage([summary("fsn", "Falkenstein", 3)], "/compute/add", [
            { step: "preflight", state: "FAILED", detail: "ufw is active. Turn it off." },
        ]);
        await act(async () => fireEvent.click(await screen.findByRole("button", { name: "Show command" })));
        expect(await screen.findByRole("heading", { name: "The Server can't install yet" })).toBeTruthy();
        expect(screen.getByText("ufw is active. Turn it off.")).toBeTruthy();
        expect(screen.getByRole("button", { name: "New setup code" })).toBeTruthy();
    });

    it("makes a new Compute once: a new setup code and another Server go to the Compute it made", async () => {
        const api = renderPage([summary("fsn", "Falkenstein", 3)]);
        fireEvent.click(await screen.findByRole("radio", { name: /New Compute/ }));
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Show command" })));
        expect(await screen.findByText(setup.installerCommand)).toBeTruthy();
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "New setup code" })));
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Back" })));
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Show command" })));
        await screen.findByText(setup.installerCommand);
        expect(api.calls.filter(({ contract }) => contract === computeContracts.createCompute)).toHaveLength(1);
        const codes = api.calls.filter(({ contract }) => contract === computeContracts.createServerSetup);
        expect(codes).toHaveLength(2);
        // Its first Server still joins with every role but Builds.
        for (const code of codes)
            expect(code).toMatchObject({
                params: { computeId: "new" },
                body: { roles: ["general", "database", "ingress"] },
            });
    });

    it("names a new Compute so it doesn't collide, and refuses a name a Compute has", async () => {
        renderPage([summary("fsn", "production", 3), summary("hel", "Production 2", 1)]);
        fireEvent.click(await screen.findByRole("radio", { name: /New Compute/ }));
        expect((screen.getByLabelText("Compute name") as HTMLInputElement).value).toBe("Production 3");
        fireEvent.change(screen.getByLabelText("Compute name"), { target: { value: "production" } });
        fireEvent.click(screen.getByRole("button", { name: "Show command" }));
        expect(screen.getByText("A Compute already has this name.")).toBeTruthy();
    });

    it("keeps a Compute that hasn't connected yet to its first Server's roles", async () => {
        renderPage([summary("fsn", "Falkenstein", 0, "CONNECTING")], "/compute/add?compute=fsn");
        await screen.findByText("for Apps · Databases · Web traffic on Compute Falkenstein");
        expect((screen.getByRole("switch") as HTMLButtonElement).disabled).toBe(true);
    });

    it("says a Compute the link names isn't here, instead of choosing another", async () => {
        renderPage([summary("fsn", "Falkenstein", 3)], "/compute/add?compute=gone");
        expect(await screen.findByRole("heading", { name: "This Compute isn't here" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Show command" })).toBeNull();
    });

    it("offers to try again when a setup code is refused", async () => {
        const api = renderPage([summary("fsn", "Falkenstein", 3)]);
        api.answer(computeContracts.createServerSetup, new ApiProblem(500, { detail: "boom" }));
        await act(async () => fireEvent.click(await screen.findByRole("button", { name: "Show command" })));
        expect(await screen.findByText("Fastploy couldn't make a setup code.")).toBeTruthy();
        api.answer(computeContracts.createServerSetup, setup);
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Try again" })));
        expect(await screen.findByText(setup.installerCommand)).toBeTruthy();
    });
});
