import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import IntegrationCard, { CredentialSection } from "./integration-card";

afterEach(cleanup);

it("gives focus back to Configure when its dialog closes", async () => {
    render(
        <IntegrationCard icon={<span />} title="GitHub" description="Deploys from repositories.">
            <p>acme</p>
        </IntegrationCard>,
    );
    const configure = screen.getByRole("button", { name: "Configure GitHub" });
    configure.focus();
    fireEvent.click(configure);
    fireEvent.click(await screen.findByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(configure);
});

it("says what one more credential is for on the last row, beside its Add button", () => {
    render(
        <CredentialSection
            id="git"
            title="Git Connections"
            description="For code outside GitHub."
            note="For code on GitLab or another Git host"
            addLabel="Add Git Connection"
            add={(button) => button}
        />,
    );
    expect(screen.getByRole("heading", { name: "Git Connections" })).toBeTruthy();
    expect(screen.getByText("For code on GitLab or another Git host")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add Git Connection" })).toBeTruthy();
});
