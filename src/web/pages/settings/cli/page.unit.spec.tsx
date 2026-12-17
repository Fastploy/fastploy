import { cleanup, render, screen, within } from "@testing-library/react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import CliPage from "./page";

afterEach(cleanup);

/** jsdom serves the page from http://localhost:3000, another Fastploy than the CLI's default. */
it("installs the CLI from this Fastploy and logs in to it, with the key under API keys", () => {
    render(<CliPage />, { wrapper: createTestRouter("/settings/cli").wrapper });
    expect(screen.getByRole("heading", { name: "CLI", level: 1 })).toBeTruthy();

    const install = screen.getByRole("region", { name: "Install" });
    expect(
        within(install).getByText(
            `curl -fsSL ${window.location.origin}/cli/install.sh | FASTPLOY_URL=${window.location.origin} sh`,
        ),
    ).toBeTruthy();
    expect(within(install).getByRole("button", { name: "Copy install command" })).toBeTruthy();
    expect(within(install).getByRole("link", { name: "Learn more" }).getAttribute("href")).toBe("/docs/cli");

    const login = screen.getByRole("region", { name: "Log in" });
    expect(within(login).getByText(`fastploy login --url ${window.location.origin}`)).toBeTruthy();
    expect(within(login).getByRole("link", { name: "API keys" }).getAttribute("href")).toBe(
        "/settings/account#api-keys",
    );
    expect(within(login).getByRole("link", { name: "Manage API keys" }).getAttribute("href")).toBe(
        "/settings/account#api-keys",
    );
});

it("lists the main commands and links to every one", () => {
    render(<CliPage />, { wrapper: createTestRouter("/settings/cli").wrapper });
    const commands = screen.getByRole("region", { name: "Commands" });
    expect(within(commands).getByText("fastploy doctor")).toBeTruthy();
    expect(within(commands).getByText("fastploy rollback web")).toBeTruthy();
    expect(within(commands).getByRole("link", { name: "All commands" }).getAttribute("href")).toBe(
        "/docs/cli-reference",
    );
});

it("copies each main command, and points coding agents at the secret handoff", () => {
    render(<CliPage />, { wrapper: createTestRouter("/settings/cli").wrapper });
    const commands = screen.getByRole("region", { name: "Commands" });
    expect(within(commands).getByRole("button", { name: "Copy rollback command" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "CLI reference" }).getAttribute("href")).toBe("/docs/cli-reference");
    expect(screen.getByText("fastploy env request")).toBeTruthy();
});
