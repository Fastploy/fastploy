import type { ContainerRegistryConnection } from "@prisma/client";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { answerFileRoutes } from "@/__tests__/app-settings-test.utils";
import { createTestApp } from "@/__tests__/app-test.utils";
import { renderManaged } from "@/__tests__/managed-file-test.utils";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import GeneralAppSource from "./app-source";

vi.mock("./app-source-wizard/app-source-wizard-dialog", () => ({ AppSourceWizardDialog: () => <p>Source wizard</p> }));
/** fastploy.yaml's save choice: the fake routes answer `{ status, data }`. */
const overrideFileFields = vi.fn(async () => ({ status: "success" }));
const proposeFileChanges = vi.fn();
afterEach(cleanup);

const source = (
    overrides: Parameters<typeof createTestApp>[0],
    { readonly = true, registryConnections = [] as ContainerRegistryConnection[] } = {},
): ReactElement => (
    <GeneralAppSource
        app={createTestApp(overrides)}
        readonly={readonly}
        registryConnections={registryConnections}
        gitConnections={[]}
        githubInstallations={[]}
    />
);
const renderSource = (...args: Parameters<typeof source>) => render(source(...args), { wrapper: TooltipProvider });

const github = {
    sourceType: "GITHUB",
    gitUrl: "https://github.com/acme/shop.git",
    gitBranch: "main",
    githubRepositoryOwner: "acme",
    githubRepositoryName: "shop",
};
const container = { sourceType: "CONTAINER", containerImageSource: "registry.example.com/shop:1" };

it("shows the repository and branch on one row, with Change for people who can edit", () => {
    const { unmount } = renderSource(github);
    expect(screen.getByText("acme/shop")).toBeTruthy();
    expect(screen.getByText("main")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Change" })).toBeNull();
    unmount();
    renderSource(github, { readonly: false });
    expect(screen.getByRole("button", { name: "Change" })).toBeTruthy();
});

it("leaves the branch off the repository's row when the branch has its own setting below", () => {
    render(
        <GeneralAppSource
            app={createTestApp(github)}
            readonly
            registryConnections={[]}
            gitConnections={[]}
            githubInstallations={[]}
            branchApart
        />,
        { wrapper: TooltipProvider },
    );
    expect(screen.getByText("acme/shop")).toBeTruthy();
    expect(screen.queryByText("main")).toBeNull();
});

// People who can only read the App receive a set username as "".
it.each([
    [{ ...container, containerRegistryUsername: "" }, "via saved credentials"],
    [{ ...container, containerRegistryUsername: null }, "Public image"],
])("says how the image is pulled without its username", (app, detail) => {
    renderSource(app);
    expect(screen.getByText("registry.example.com/shop:1")).toBeTruthy();
    expect(screen.getByText(detail)).toBeTruthy();
});

it("names the Container Registry that pulls an image, chosen for the App or matched", () => {
    const registryConnections = [
        { id: "broad", name: "Example", registryHost: "registry.example.com", createdAt: new Date("2026-01-01") },
        { id: "narrow", name: "Example shop", registryHost: "registry.example.com/shop", createdAt: new Date() },
    ] as ContainerRegistryConnection[];
    const { unmount } = renderSource(
        { ...container, containerImageSource: "registry.example.com/shop/web:1" },
        { registryConnections },
    );
    expect(screen.getByText("via Example shop")).toBeTruthy();
    unmount();
    renderSource({ ...container, containerRegistryConnectionId: "broad" }, { registryConnections });
    expect(screen.getByText("via Example")).toBeTruthy();
});

it("offers to connect a source when there is none", () => {
    renderSource({ sourceType: "GIT", gitUrl: null, gitBranch: null }, { readonly: false });
    expect(screen.getByText("No source")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect source" })).toBeTruthy();
});

it("asks how to keep a change to the source fastploy.yaml sets before opening the wizard", async () => {
    const api = createTestApi();
    answerFileRoutes(api, { overrideFileFields, proposeFileChanges });
    renderManaged(source(github, { readonly: false }), ["sourceType"], { wrapper: api.wrapper });
    expect(screen.getAllByLabelText("In fastploy.yaml")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    let dialog = await screen.findByRole("dialog", { name: "This setting is in fastploy.yaml" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(overrideFileFields).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    dialog = await screen.findByRole("dialog", { name: "This setting is in fastploy.yaml" });
    fireEvent.click(within(dialog).getByText("Save as a temporary override"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Source wizard")).toBeTruthy();
    expect(overrideFileFields).toHaveBeenCalledWith("demo-app", ["sourceType"]);
});
