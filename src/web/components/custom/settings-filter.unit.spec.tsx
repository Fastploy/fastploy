import { IconRocket } from "@tabler/icons-react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { RareSetting, Setting } from "./settings-filter";
import { SettingsSections } from "./settings-sections";

afterEach(cleanup);

const deploy = {
    id: "deploy",
    title: "Deploy",
    icon: <IconRocket />,
    content: (
        <Setting terms="Start command card">
            <Setting>
                <p>Command</p>
            </Setting>
            <Setting terms="Pre-deploy">
                <p>Migrations</p>
            </Setting>
            <RareSetting terms="Run as user, UID">
                <p>User ID</p>
            </RareSetting>
            <RareSetting terms="Stopping, stop signal" set>
                <p>Stop signal</p>
            </RareSetting>
        </Setting>
    ),
};
const scale = { id: "scale", title: "Scale", icon: <IconRocket />, content: <p>Replicas</p> };

const filter = (query: string) =>
    fireEvent.change(screen.getByLabelText("Filter settings"), { target: { value: query } });
const shown = (text: string) => {
    const element = screen.queryByText(text);
    return !!element && !element.closest("[hidden]");
};

it("keeps rare settings out of sight, counted, until Show all settings, except one that holds a value", () => {
    render(<SettingsSections sections={[deploy, scale]} />);
    expect(shown("User ID")).toBe(false);
    expect(shown("Stop signal")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Show all settings (1 more)" }));
    expect(shown("User ID")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Show fewer settings" }));
    expect(shown("User ID")).toBe(false);
});

it("hides the settings a query misses, finds rare ones by their terms, and keeps a card found by its own terms whole", () => {
    render(<SettingsSections sections={[deploy, scale]} />);
    filter("uid");
    expect(shown("User ID")).toBe(true);
    expect(shown("Command")).toBe(false);
    expect(shown("Migrations")).toBe(false);
    expect(document.getElementById("settings-section-scale")?.hidden).toBe(true);

    filter("start command");
    expect(shown("Command")).toBe(true);
    expect(shown("Migrations")).toBe(true);

    filter("deploy");
    expect(shown("Migrations")).toBe(true);
    expect(shown("Command")).toBe(true);
});

it("shows every setting where no filter offers to hide them", () => {
    render(<SettingsSections sections={[deploy]} filterable={false} />);
    expect(shown("User ID")).toBe(true);
    expect(screen.queryByRole("button", { name: /Show all settings/ })).toBeNull();
});
