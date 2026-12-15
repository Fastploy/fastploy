import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { createTestApi, testMe } from "@/__tests__/api-test-client";
import { answerImageLookups } from "@/__tests__/image-lookups.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import { Command, CommandInput, CommandList } from "@/web/components/ui/command";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { ContainerImagePage, useConnectRegistry } from "./container-image-page";

const mocks = vi.hoisted(() => ({
    choices: vi.fn(),
    inspect: vi.fn(),
    repositories: vi.fn(),
    tags: vi.fn(),
    quick: vi.fn(),
}));

let api = createTestApi();
let routing = createTestRouter();

function Providers({ children }: { children: ReactNode }) {
    return (
        <routing.wrapper>
            <api.wrapper>
                <TooltipProvider>{children}</TooltipProvider>
            </api.wrapper>
        </routing.wrapper>
    );
}

const acme = { id: "acme", name: "GHCR acme", provider: "GHCR", registryHost: "ghcr.io/acme", createdAt: new Date() };
const success = <T,>(data: T) => ({ status: "success", data });

/** The page as the New menu holds it: in the menu's list, with the registry dialog outside it. */
function Page() {
    const [search, setSearch] = useState("");
    const registry = useConnectRegistry();
    return (
        <>
            <Command shouldFilter={false}>
                <CommandInput value={search} onValueChange={setSearch} placeholder="Image" />
                <CommandList>
                    <ContainerImagePage
                        image={search}
                        quickCreate={mocks.quick}
                        setSearch={setSearch}
                        connectRegistry={registry.connect}
                    />
                </CommandList>
            </Command>
            {registry.dialog}
        </>
    );
}

const input = () => screen.getByPlaceholderText("Image") as HTMLInputElement;
const option = (name: string | RegExp) => screen.getByRole("option", { name });

/**
 * Lookups wait on a timer: the lists at once, an image's inspection until typing pauses for 400 ms. Tests that
 * type an image run on fake timers and move past the pause instead of waiting for it.
 */
const fakeTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
async function settle() {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
    });
}

beforeEach(() => {
    api = createTestApi();
    routing = createTestRouter();
    answerImageLookups(api, mocks);
    vi.stubGlobal(
        "ResizeObserver",
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        },
    );
    Element.prototype.scrollIntoView = vi.fn();
    mocks.choices.mockResolvedValue(success([acme]));
    mocks.inspect.mockResolvedValue(
        success({ connection: { id: "acme", name: "GHCR acme" }, ports: [3000, 9090], problem: null, message: null }),
    );
    mocks.repositories.mockResolvedValue(success(["ghcr.io/acme/api", "ghcr.io/acme/web"]));
    mocks.tags.mockResolvedValue(success(["latest", "1.2"]));
});

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

it("browses a connection's repositories and tags, then adds the image it picked with that connection", async () => {
    fakeTimers();
    render(<Page />, { wrapper: Providers });
    await settle();
    fireEvent.click(option(/GHCR acme/));
    await settle();
    expect(screen.getByRole("option", { name: /ghcr.io\/acme\/api/ })).toBeTruthy();
    expect(mocks.repositories).toHaveBeenCalledWith("acme");
    fireEvent.change(input(), { target: { value: "web" } });
    expect(screen.queryByRole("option", { name: /ghcr.io\/acme\/api/ })).toBeNull();
    fireEvent.click(option(/ghcr.io\/acme\/web/));
    await settle();

    expect(screen.getByRole("option", { name: /1.2/ })).toBeTruthy();
    expect(mocks.tags).toHaveBeenCalledWith("ghcr.io/acme/web", "acme");
    fireEvent.click(option(/1.2/));

    expect(input().value).toBe("ghcr.io/acme/web:1.2");
    await settle();
    expect(screen.getByText("Pulled with GHCR acme. It exposes ports 3000, 9090.")).toBeTruthy();
    expect(mocks.inspect).toHaveBeenCalledWith("ghcr.io/acme/web:1.2", "acme");
    fireEvent.change(screen.getByLabelText("Port"), { target: { value: "9090" } });
    await act(async () => fireEvent.click(option(/ghcr.io\/acme\/web:1.2/)));
    expect(mocks.quick).toHaveBeenCalledWith(
        "image",
        {
            kind: "image",
            containerImageSource: "ghcr.io/acme/web:1.2",
            containerRegistryConnectionId: "acme",
            port: 9090,
        },
        "ghcr.io/acme/web:1.2",
        "deploy",
        "web",
    );

    // An image outside the connection's namespace goes back to the best match.
    fireEvent.change(input(), { target: { value: "nginx:1" } });
    await settle();
    expect(mocks.inspect).toHaveBeenLastCalledWith("nginx:1", null);
});

it("goes back from tags to repositories to registries", async () => {
    render(<Page />, { wrapper: Providers });
    fireEvent.click(await screen.findByRole("option", { name: /GHCR acme/ }));
    fireEvent.click(await screen.findByRole("option", { name: /ghcr.io\/acme\/web/ }));
    await screen.findByRole("option", { name: /latest/ });
    fireEvent.click(option(/All repositories/));
    expect(await screen.findByRole("option", { name: /ghcr.io\/acme\/api/ })).toBeTruthy();
    fireEvent.click(option(/All registries/));
    expect(await screen.findByRole("option", { name: /GHCR acme/ })).toBeTruthy();
});

it("warns about a private image no connection covers, and still adds it", async () => {
    mocks.inspect.mockResolvedValue(
        success({ connection: null, ports: [], problem: "unauthorized", message: "Fastploy can't pull quay.io/a/b." }),
    );
    fakeTimers();
    render(<Page />, { wrapper: Providers });
    fireEvent.change(input(), { target: { value: "quay.io/a/b" } });
    await settle();

    expect(screen.getByText(/Fastploy can't pull quay.io\/a\/b./)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Add a Container Registry" }).getAttribute("href")).toBe(
        "/settings/integrations",
    );
    expect(mocks.inspect).toHaveBeenCalledWith("quay.io/a/b", null);
    await act(async () => fireEvent.click(option(/quay.io\/a\/b/)));
    expect(mocks.quick).toHaveBeenCalledWith(
        "image",
        { kind: "image", containerImageSource: "quay.io/a/b", containerRegistryConnectionId: null, port: undefined },
        "quay.io/a/b",
        "deploy",
        "b",
    );
});

it("adds the image without deploying when its Variables come first", async () => {
    fakeTimers();
    render(<Page />, { wrapper: Providers });
    fireEvent.change(input(), { target: { value: "nginx:1" } });
    await settle();
    screen.getByText(/It exposes ports 3000, 9090./);
    const row = option(/nginx:1/);
    const variablesFirst = row.querySelector<HTMLButtonElement>("[data-alternate]");
    expect(variablesFirst?.getAttribute("aria-label")).toBe("Add variables first");
    await act(async () => variablesFirst?.click());
    expect(mocks.quick).toHaveBeenCalledTimes(1);
    expect(mocks.quick).toHaveBeenCalledWith(
        "image",
        expect.objectContaining({ port: 3000 }),
        "nginx:1",
        "variables",
        "nginx",
    );
});

it("does not add an image its registry says does not exist", async () => {
    mocks.inspect.mockResolvedValue(
        success({ connection: null, ports: [], problem: "not_found", message: "nginx:1.99 does not exist." }),
    );
    fakeTimers();
    render(<Page />, { wrapper: Providers });
    fireEvent.change(input(), { target: { value: "nginx:1.99" } });
    await settle();

    expect(screen.getByText(/nginx:1.99 does not exist./)).toBeTruthy();
    expect(option(/nginx:1.99/).getAttribute("aria-disabled")).toBe("true");
    expect(option(/nginx:1.99/).querySelector("[data-alternate]")).toBeNull();
    await act(async () => fireEvent.click(option(/nginx:1.99/)));
    expect(mocks.quick).not.toHaveBeenCalled();
});

it("says why a connection's repositories cannot be listed, and when nothing matches", async () => {
    mocks.repositories.mockResolvedValue({ status: "error", message: "GitHub refused the token." });
    render(<Page />, { wrapper: Providers });
    fireEvent.click(await screen.findByRole("option", { name: /GHCR acme/ }));
    expect(await screen.findByText("GitHub refused the token.")).toBeTruthy();
    cleanup();

    mocks.repositories.mockResolvedValue(success([]));
    render(<Page />, { wrapper: Providers });
    fireEvent.click(await screen.findByRole("option", { name: /GHCR acme/ }));
    expect(await screen.findByText("GHCR acme lists no repositories. Type the image name instead.")).toBeTruthy();
    fireEvent.change(input(), { target: { value: "zzz" } });
    expect(screen.getByText("Nothing matches “zzz”.")).toBeTruthy();
});

it("connects a registry over the picker for an admin, then opens the saved connection's repositories", async () => {
    mocks.choices.mockResolvedValueOnce(success([])).mockResolvedValue(success([acme]));
    api.answer(appContracts.getMe, testMe());
    api.answer(appContracts.saveRegistryConnection, { message: "Container Registry saved", connection: acme });
    render(<Page />, { wrapper: Providers });
    fireEvent.click(await screen.findByRole("option", { name: /Connect a registry/ }));
    const dialog = await screen.findByRole("dialog", { name: "Add Container Registry" });
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "GHCR acme" } });
    fireEvent.change(within(dialog).getByPlaceholderText("ghcr.io"), { target: { value: "ghcr.io/acme" } });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Add Container Registry" })));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByRole("option", { name: /ghcr.io\/acme\/api/ })).toBeTruthy();
    expect(mocks.repositories).toHaveBeenCalledWith("acme");
    expect(routing.navigate).not.toHaveBeenCalled();
});

it("submits the registry form on Enter, which never reaches the picker's rows behind it", async () => {
    api.answer(appContracts.getMe, testMe());
    api.answer(appContracts.saveRegistryConnection, { message: "Container Registry saved", connection: acme });
    render(<Page />, { wrapper: Providers });
    // A connection is listed, so the picker has a row Enter could pick.
    expect(await screen.findByRole("option", { name: /GHCR acme/ })).toBeTruthy();
    fireEvent.click(option(/Connect a registry/));
    const dialog = await screen.findByRole("dialog", { name: "Add Container Registry" });
    const name = within(dialog).getByLabelText("Name") as HTMLInputElement;
    fireEvent.change(name, { target: { value: "GHCR acme" } });
    fireEvent.change(within(dialog).getByPlaceholderText("ghcr.io"), { target: { value: "ghcr.io/acme" } });

    const notCancelled = fireEvent.keyDown(name, { key: "Enter" });
    expect(notCancelled).toBe(true);
    expect(mocks.repositories).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Add Container Registry" })).toBeTruthy();
    // jsdom submits no form on Enter; a browser does, for an Enter nobody cancelled.
    await act(async () => name.form?.requestSubmit());
    await waitFor(() =>
        expect(api.calls.some(({ contract }) => contract === appContracts.saveRegistryConnection)).toBe(true),
    );
    expect(mocks.quick).not.toHaveBeenCalled();
});

it("offers connecting a registry to admins only", async () => {
    mocks.choices.mockResolvedValue(success([]));
    api.answer(appContracts.getMe, testMe({ admin: false }));
    render(<Page />, { wrapper: Providers });
    await waitFor(() => expect(mocks.choices).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(screen.queryByRole("option", { name: /Connect a registry/ })).toBeNull();
});
