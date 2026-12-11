import type { ContainerRegistryConnection, GitConnection } from "@prisma/client";
import { act, render as baseRender, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ComponentType, ReactElement, ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { answerImageLookups } from "@/__tests__/image-lookups.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import type { AppSourceInfoInputModel } from "@/shared/model/app-source-info.model";
import { ContainerImageStep } from "./container-image-step";
import { GitHttpsUrlStep } from "./git-https-url-step";

let routing = createTestRouter();
/** Renders inside a test router, as links and navigation hooks need, around the spec's own wrapper if it gives one. */
function render(ui: ReactElement, options: { wrapper?: ComponentType<{ children: ReactNode }> } = {}) {
    routing = createTestRouter();
    const Inner = options.wrapper;
    return baseRender(ui, {
        wrapper: ({ children }) => <routing.wrapper>{Inner ? <Inner>{children}</Inner> : children}</routing.wrapper>,
    });
}

const registryActions = vi.hoisted(() => ({
    inspectImage: vi.fn(),
    listImageTags: vi.fn(),
    listRegistryRepositories: vi.fn(),
    listRegistryConnectionChoices: vi.fn(),
}));
let api = createTestApi();
vi.mock("@/web/components/custom/choice-select", () => ({
    ChoiceSelect: ({
        value,
        options,
        onValueChange,
    }: {
        value: string;
        options: { value: string; label: string }[];
        onValueChange: (value: string) => void;
    }) => (
        <select aria-label="Connection" value={value} onChange={(event) => onValueChange(event.target.value)}>
            {options.map((option) => (
                <option key={option.value} value={option.value}>
                    {option.label}
                </option>
            ))}
        </select>
    ),
}));

const onChange = vi.fn();
const setShow = vi.fn();
const form = (patch: Partial<AppSourceInfoInputModel>) => patch as AppSourceInfoInputModel;
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const password = () => screen.getByText(/password/).parentElement?.querySelector("input") as HTMLInputElement;

/**
 * The image is inspected once typing pauses for 400 ms. Tests that wait for the inspection run on fake timers and
 * move past the pause instead of waiting for it.
 */
const fakeTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
async function settle() {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
    });
}

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.useRealTimers();
});

describe("GitHttpsUrlStep", () => {
    const connections = [{ id: "connection", name: "Company Git" }] as GitConnection[];
    const renderStep = (formData: AppSourceInfoInputModel, showCredentials = true) =>
        render(
            <GitHttpsUrlStep
                formData={formData}
                connections={connections}
                showCredentials={showCredentials}
                showToken={false}
                setShowToken={setShow}
                onChange={onChange}
                isLoadingBranches={false}
                branchError={null}
                onRetry={vi.fn()}
            />,
        );

    it("clears the branch when the URL changes and hides credentials without a URL", () => {
        renderStep(form({}), false);
        expect((screen.getByLabelText("Git URL") as HTMLInputElement).value).toBe("");
        change("Git URL", "https://git.example.com/repo.git");
        expect(onChange).toHaveBeenCalledWith({ gitUrl: "https://git.example.com/repo.git", gitBranch: "" });
        expect(screen.queryByLabelText("Connection")).toBeNull();
        expect(screen.queryByText("Git username")).toBeNull();
    });

    it("takes manual credentials or a connection", () => {
        renderStep(form({ gitUrl: "https://git.example.com/repo.git" }));
        change("Git username", "git");
        expect(onChange).toHaveBeenCalledWith({ gitUsername: "git" });
        fireEvent.change(password(), { target: { value: "token" } });
        expect(onChange).toHaveBeenCalledWith({ gitToken: "token" });
        fireEvent.click(screen.getByRole("button", { name: "Show secret" }));
        expect(setShow).toHaveBeenCalledWith(true);
        change("Connection", "connection");
        expect(onChange).toHaveBeenLastCalledWith({ gitConnectionId: "connection", gitUsername: "", gitToken: "" });
        change("Connection", "manual");
        expect(onChange).toHaveBeenLastCalledWith({ gitConnectionId: null, gitUsername: "", gitToken: "" });
    });

    it("hides manual credentials while a connection is selected", () => {
        renderStep(form({ gitUrl: "https://git.example.com/repo.git", gitConnectionId: "connection" }));
        expect((screen.getByLabelText("Connection") as HTMLSelectElement).value).toBe("connection");
        expect(screen.queryByText("Git username")).toBeNull();
    });
});

describe("ContainerImageStep", () => {
    const connections = [
        { id: "registry", name: "GHCR", registryHost: "ghcr.io", createdAt: new Date("2026-01-01") },
    ] as ContainerRegistryConnection[];
    const renderStep = (formData: AppSourceInfoInputModel, showCredentials = true) =>
        render(
            <ContainerImageStep
                formData={formData}
                connections={connections}
                showCredentials={showCredentials}
                showPassword
                setShowPassword={setShow}
                asksPassword
                onChange={onChange}
            />,
            { wrapper: api.wrapper },
        );
    const inspected = (patch: object = {}) => ({
        status: "success",
        data: { connection: { id: "registry", name: "GHCR" }, ports: [3000], problem: null, message: null, ...patch },
    });
    beforeEach(() => {
        api = createTestApi();
        answerImageLookups(api, {
            choices: registryActions.listRegistryConnectionChoices,
            inspect: registryActions.inspectImage,
            repositories: registryActions.listRegistryRepositories,
            tags: registryActions.listImageTags,
        });
        registryActions.inspectImage.mockResolvedValue(inspected());
        registryActions.listRegistryRepositories.mockResolvedValue({ status: "success", data: ["ghcr.io/team/api"] });
        registryActions.listImageTags.mockResolvedValue({ status: "success", data: ["latest", "1.2"] });
    });

    it("changes the image and says who pulls it and which port it exposes", async () => {
        fakeTimers();
        renderStep(form({ containerImageSource: "ghcr.io/team/api:1.2", containerRegistryConnectionId: "" }), false);
        change("Image name", "nginx:1");
        expect(onChange).toHaveBeenCalledWith({ containerImageSource: "nginx:1" });
        await settle();
        expect(screen.getByText("Pulled with GHCR. It exposes port 3000.")).toBeTruthy();
        expect(registryActions.inspectImage).toHaveBeenCalledWith("ghcr.io/team/api:1.2", null);
        expect((screen.getByLabelText("Connection") as HTMLSelectElement).value).toBe("auto");
        expect(screen.getByRole("option", { name: "Best match: GHCR" })).toBeTruthy();
        expect(screen.queryByText("Registry username")).toBeNull();
    });

    it("warns when a private image has no connection, and links to add one", async () => {
        registryActions.inspectImage.mockResolvedValue(
            inspected({
                connection: null,
                ports: [],
                problem: "unauthorized",
                message: "Fastploy can't pull quay.io/a/b.",
            }),
        );
        fakeTimers();
        renderStep(form({ containerImageSource: "quay.io/a/b" }));
        await settle();
        expect(screen.getByText(/Fastploy can't pull quay.io\/a\/b./)).toBeTruthy();
        expect(screen.getByRole("link", { name: "Add a Container Registry" }).getAttribute("href")).toBe(
            "/settings/integrations",
        );
    });

    it("suggests the chosen connection's repositories, then a repository's tags", async () => {
        const { container } = renderStep(form({ containerImageSource: "", containerRegistryConnectionId: "registry" }));
        const options = () =>
            [...container.querySelectorAll("datalist option")].map((option) => option.getAttribute("value"));
        await waitFor(() => expect(options()).toEqual(["ghcr.io/team/api"]));
        expect(registryActions.listRegistryRepositories).toHaveBeenCalledWith("registry");
        cleanup();
        const tagged = renderStep(
            form({ containerImageSource: "ghcr.io/team/api", containerRegistryConnectionId: "registry" }),
        );
        await waitFor(() =>
            expect(
                [...tagged.container.querySelectorAll("datalist option")].map((option) => option.getAttribute("value")),
            ).toEqual(["ghcr.io/team/api:latest", "ghcr.io/team/api:1.2"]),
        );
        expect(registryActions.listImageTags).toHaveBeenCalledWith("ghcr.io/team/api", "registry");
    });

    it("takes manual registry credentials, a connection, or the best match", () => {
        renderStep(form({ containerImageSource: "ghcr.io/team/api", containerRegistryConnectionId: null }));
        change("Registry username", "me");
        expect(onChange).toHaveBeenCalledWith({ containerRegistryUsername: "me" });
        fireEvent.change(password(), { target: { value: "secret" } });
        expect(onChange).toHaveBeenCalledWith({ containerRegistryPassword: "secret" });
        expect(screen.getByText("Enter one for this registry, or clear the username.")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Hide secret" }));
        expect(setShow).toHaveBeenCalledWith(false);
        expect(registryActions.inspectImage).not.toHaveBeenCalled();
        const reset = { containerRegistryUsername: "", containerRegistryPassword: "" };
        change("Connection", "registry");
        expect(onChange).toHaveBeenLastCalledWith({ containerRegistryConnectionId: "registry", ...reset });
        change("Connection", "auto");
        expect(onChange).toHaveBeenLastCalledWith({ containerRegistryConnectionId: "", ...reset });
        change("Connection", "manual");
        expect(onChange).toHaveBeenLastCalledWith({ containerRegistryConnectionId: null, ...reset });
    });

    it("points to Integrations only when no registry is connected", () => {
        renderStep(form({}), false);
        expect(screen.queryByText(/No registry connected/)).toBeNull();
        cleanup();
        render(
            <ContainerImageStep
                formData={form({})}
                connections={[]}
                showCredentials={false}
                showPassword={false}
                setShowPassword={setShow}
                onChange={onChange}
            />,
            { wrapper: api.wrapper },
        );
        expect(screen.getByText(/No registry connected/).textContent).toBe(
            "No registry connected. Connect one under Integrations to pick images and pull private ones.",
        );
        expect(screen.getByRole("link", { name: "Connect one under Integrations" }).getAttribute("href")).toBe(
            "/settings/integrations",
        );
    });

    it("hides manual credentials while a registry connection is selected", () => {
        renderStep(form({ containerImageSource: "ghcr.io/team/api", containerRegistryConnectionId: "registry" }));
        expect((screen.getByLabelText("Connection") as HTMLSelectElement).value).toBe("registry");
        expect(screen.queryByText("Registry username")).toBeNull();
    });
});
