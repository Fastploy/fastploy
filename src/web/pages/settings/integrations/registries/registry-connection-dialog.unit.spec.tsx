import { cleanup, fireEvent, render as renderPlain, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import type { RegistryConnectionView } from "@/shared/contracts/app/integrations";
import type { ContainerRegistryConnectionEditModel } from "@/shared/model/container-registry-connection-edit.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { applyProviderDefaults } from "./registry-connection.utils";
import { GHCR_TOKEN_URL, RegistryConnectionDialog } from "./registry-connection-dialog";

const render = (ui: ReactElement) =>
    renderPlain(<TooltipProvider>{ui}</TooltipProvider>, { wrapper: createTestApi().wrapper });

function fakeForm(values: Partial<ContainerRegistryConnectionEditModel>) {
    const state: Partial<ContainerRegistryConnectionEditModel> = { ...values };
    return {
        state,
        form: {
            getValues: ((key: keyof ContainerRegistryConnectionEditModel) => state[key]) as never,
            setValue: ((key: keyof ContainerRegistryConnectionEditModel, value: string) => {
                state[key] = value as never;
            }) as never,
        },
    };
}

function connection(provider: string): RegistryConnectionView {
    return {
        id: "r1",
        name: "Work",
        provider,
        registryHost: "ghcr.io",
        username: "octo",
    };
}

describe("applyProviderDefaults", () => {
    it("fills GHCR's name, host and the connected GitHub username into an empty form", () => {
        const { form, state } = fakeForm({ name: "", registryHost: "", username: "" });
        applyProviderDefaults(form, "GENERIC", "GHCR", "octocat");
        expect(state).toEqual({ name: "GitHub Container Registry", registryHost: "ghcr.io", username: "octocat" });
    });

    it("replaces the previous provider's defaults but keeps what the person typed", () => {
        const { form, state } = fakeForm({ name: "Work images", registryHost: "ghcr.io", username: "me" });
        applyProviderDefaults(form, "GHCR", "DOCKER_HUB", "octocat");
        expect(state).toEqual({ name: "Work images", registryHost: "docker.io", username: "me" });
    });

    it("clears a known host when switching to a generic registry", () => {
        const { form, state } = fakeForm({ name: "GitLab Registry", registryHost: "registry.gitlab.com" });
        applyProviderDefaults(form, "GITLAB", "GENERIC");
        expect(state).toEqual({ name: "", registryHost: "" });
    });
});

describe("RegistryConnectionDialog", () => {
    beforeEach(() => {
        vi.stubGlobal(
            "ResizeObserver",
            class {
                observe() {}
                unobserve() {}
                disconnect() {}
            },
        );
    });
    afterEach(cleanup);

    it("links GHCR to GitHub's token form with the read:packages scope ticked", () => {
        render(<RegistryConnectionDialog connection={connection("GHCR")} open onOpenChange={() => undefined} />);
        const link = screen.getByRole("link", { name: /Create one on GitHub/ });
        expect(link.getAttribute("href")).toBe(GHCR_TOKEN_URL);
        expect(new URL(GHCR_TOKEN_URL).searchParams.get("scopes")).toBe("read:packages");
        expect(link.getAttribute("target")).toBe("_blank");
    });

    it("shows no GitHub token link for other registries", () => {
        render(<RegistryConnectionDialog connection={connection("GENERIC")} open onOpenChange={() => undefined} />);
        expect(screen.queryByRole("link", { name: /Create one on GitHub/ })).toBeNull();
    });

    it("explains in a hint that an owner limits a connection to its images", async () => {
        render(<RegistryConnectionDialog connection={connection("GHCR")} open onOpenChange={() => undefined} />);
        fireEvent.focus(screen.getByRole("button", { name: "More information" }));
        expect(
            (await screen.findAllByText("Add an owner, like ghcr.io/acme, to use it only for that owner's images."))
                .length,
        ).toBeGreaterThan(0);
    });
});
