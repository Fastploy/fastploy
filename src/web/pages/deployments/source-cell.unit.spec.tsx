import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SourceCell } from "./source-cell";

afterEach(cleanup);

it("shows a dash without a source", () => {
    render(<SourceCell label="commit SHA" />);
    expect(screen.getByText("—")).toBeTruthy();
});

it("copies the full value from its short form and keeps the detail's full text in its title", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    render(
        <SourceCell value="0123456" copyValue="0123456789" label="commit SHA" detail="Fix login" marker="Rebuild" />,
    );
    expect(screen.getByText("Fix login").getAttribute("title")).toBe("Fix login");
    expect(screen.getByText("Rebuild")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Copy commit SHA" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("0123456789"));
    vi.unstubAllGlobals();
});

it("shows a message without a SHA, and a mono detail", () => {
    const { rerender } = render(<SourceCell label="commit SHA" detail="Manual deploy" />);
    expect(screen.queryByRole("button")).toBeNull();
    rerender(<SourceCell value="1.2" label="image" detail="3f2a3f2a" detailMono />);
    expect(screen.getByText("3f2a3f2a").className).toContain("font-mono");
});
