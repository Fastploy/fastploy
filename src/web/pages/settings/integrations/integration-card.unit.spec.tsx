import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import IntegrationCard, { CredentialBlock } from "./integration-card";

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

it("puts what a kind of credential is for behind a help dot the keyboard reaches", () => {
    render(
        <TooltipProvider>
            <CredentialBlock
                title="Git Connections"
                hint="Clone private repositories over HTTPS or SSH."
                count={0}
                addLabel="Add Git Connection"
                add={(button) => button}
            />
        </TooltipProvider>,
    );
    expect(screen.getByRole("button", { name: "About Git Connections" })).toBeTruthy();
});
