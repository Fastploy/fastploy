import { render, screen } from "@testing-library/react";
import { ComposeEditor } from "./compose-editor";

it("shows a placeholder until the YAML editor has loaded", async () => {
    const { container } = render(<ComposeEditor value={"services:\n  web: {}"} readOnly />);
    expect(container.querySelector(".cm-editor")).toBeNull();
    expect(await screen.findByText("services")).toBeTruthy();
    expect(container.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("false");
});
