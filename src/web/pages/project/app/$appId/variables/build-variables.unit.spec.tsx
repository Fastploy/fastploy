import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { answerFileRoutes } from "@/__tests__/app-settings-test.utils";
import { createTestApp } from "@/__tests__/app-test.utils";
import { renderManaged } from "@/__tests__/managed-file-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { TooltipProvider } from "@/web/components/ui/tooltip";

const mocks = vi.hoisted(() => ({ keys: vi.fn(), save: vi.fn(), saved: vi.fn() }));
vi.mock("../deploy-now", () => ({ deployNowAction: () => ({ label: "Deploy now", onClick: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { success: mocks.saved } }));
/** fastploy.yaml's save choice: the fake routes answer `{ status, data }`. */
const overrideFileFields = vi.fn(async () => ({ status: "success" }));
const proposeFileChanges = vi.fn();

import BuildVariables from "./build-variables";

type FakeResult = { status: string; data?: unknown; message?: string; errors?: Record<string, string[]> };
/** The fake API answers `{ status, data }` with its data, and anything else with the problem the API sends for its message. */
async function asAnswer(result: Promise<FakeResult> | FakeResult | undefined) {
    const answered = await result;
    if (!answered || answered.status === "success") return answered?.data;
    return answered.errors
        ? new ApiProblem(422, { detail: answered.message, code: "validation", errors: answered.errors })
        : new ApiProblem(400, { detail: answered.message });
}
let api = createTestApi();
const withApi = ({ children }: { children: ReactNode }) => (
    <api.wrapper>
        <TooltipProvider>{children}</TooltipProvider>
    </api.wrapper>
);
beforeEach(() => {
    api = createTestApi();
    answerFileRoutes(api, { overrideFileFields, proposeFileChanges });
    api.answer(appContracts.listAppZeeliVaultKeys, ({ params }) => asAnswer(mocks.keys(params.appId)));
    api.answer(appContracts.saveAppBuildVariableNames, ({ params, body }) =>
        asAnswer(mocks.save(null, body, params.appId)),
    );
});

const app = createTestApp({ id: "app-1", sourceType: "GITHUB", buildVariableNames: ["SENTRY_AUTH_TOKEN"] });
const rows = () => within(screen.getByText("SENTRY_AUTH_TOKEN").closest(".list-group") as HTMLElement);
const nameInput = () => screen.getByRole("combobox", { name: "Variable the build reads" });

function renderBuild(props: Partial<Parameters<typeof BuildVariables>[0]> = {}) {
    return render(
        <BuildVariables
            app={app}
            variableNames={["DATABASE_URL", "NEXT_PUBLIC_API_URL", "SENTRY_AUTH_TOKEN"]}
            vaultLinked={false}
            readonly={false}
            {...props}
        />,
        { wrapper: withApi },
    );
}

describe("BuildVariables", () => {
    afterEach(() => {
        cleanup();
        vi.clearAllMocks();
    });

    it("lists marked names and locks the automatic ones with the framework that reads them", () => {
        renderBuild();
        expect(rows().getByText("NEXT_PUBLIC_API_URL")).toBeTruthy();
        expect(rows().getByText(/Automatic: Next\.js/)).toBeTruthy();
        expect(rows().getByRole("button", { name: "Stop reading SENTRY_AUTH_TOKEN at build" })).toBeTruthy();
        expect(rows().queryByText("DATABASE_URL")).toBeNull();
        expect(rows().queryByRole("button", { name: /NEXT_PUBLIC_API_URL/ })).toBeNull();
        expect(mocks.keys).not.toHaveBeenCalled();
    });

    it("offers Zeeli Vault keys when the Environment reads Vault", async () => {
        mocks.keys.mockResolvedValue({ status: "success", data: ["VITE_KEY", "STRIPE_KEY"] });
        const { container } = renderBuild({ vaultLinked: true });
        expect(await screen.findByText("VITE_KEY")).toBeTruthy();
        const options = [...container.querySelectorAll("datalist option")].map((option) =>
            option.getAttribute("value"),
        );
        expect(options).toEqual(["DATABASE_URL", "STRIPE_KEY"]);
    });

    it("adds a typed name with Enter, refuses automatic ones, removes one, and saves the list", async () => {
        mocks.save.mockResolvedValue({ status: "success", data: { buildVariableNames: ["NPM_TOKEN"] } });
        const { container } = renderBuild();

        fireEvent.change(nameInput(), { target: { value: "VITE_API" } });
        fireEvent.keyDown(nameInput(), { key: "Enter" });
        expect(screen.getByText("Builds read VITE_API automatically (Vite).")).toBeTruthy();

        fireEvent.change(nameInput(), { target: { value: " NPM_TOKEN " } });
        fireEvent.click(screen.getByRole("button", { name: "Add" }));
        expect((nameInput() as HTMLInputElement).value).toBe("");
        fireEvent.click(screen.getByRole("button", { name: "Stop reading SENTRY_AUTH_TOKEN at build" }));
        expect(screen.getByText("NPM_TOKEN")).toBeTruthy();

        fireEvent.submit(container.querySelector("form") as HTMLFormElement);
        await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(1));
        expect(mocks.save.mock.calls[0].slice(1)).toEqual([{ buildVariableNames: ["NPM_TOKEN"] }, "app-1"]);
        // NPM_TOKEN marked and SENTRY_AUTH_TOKEN unmarked: two changes, though one field holds them.
        await waitFor(() =>
            expect(mocks.saved).toHaveBeenCalledWith(
                "Build variables saved",
                expect.objectContaining({ description: "Deploy the App to apply the changes." }),
            ),
        );
    });

    it("shows people who cannot change the App the list without controls", () => {
        renderBuild({ readonly: true });
        expect(screen.queryByRole("combobox")).toBeNull();
        expect(screen.queryByRole("button", { name: /Stop reading/ })).toBeNull();
        cleanup();
        renderBuild({ readonly: true, app: { ...app, buildVariableNames: [] }, variableNames: [] });
        expect(screen.getByText("The build reads no variables.")).toBeTruthy();
    });

    it("asks how to keep a change to the list fastploy.yaml's build.env sets", async () => {
        mocks.save.mockResolvedValue({ status: "success", data: { buildVariableNames: [] } });
        const { container } = renderManaged(
            <BuildVariables app={app} variableNames={[]} vaultLinked={false} readonly={false} />,
            ["buildVariableNames"],
            { wrapper: api.wrapper },
        );
        fireEvent.click(screen.getByRole("button", { name: "Stop reading SENTRY_AUTH_TOKEN at build" }));
        fireEvent.submit(container.querySelector("form") as HTMLFormElement);
        const dialog = await screen.findByRole("dialog", { name: "This setting is in fastploy.yaml" });
        fireEvent.click(within(dialog).getByText("Save as a temporary override"));
        fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
        await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(1));
        expect(overrideFileFields).toHaveBeenCalledWith("app-1", ["buildVariableNames"]);
    });
});
