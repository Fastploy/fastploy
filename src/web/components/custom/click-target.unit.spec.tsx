import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ClickTarget } from "./click-target";

afterEach(cleanup);

it("acts as a button: Enter and Space click it, unless its own key handler already handled the key", () => {
    const onClick = vi.fn();
    render(
        <ClickTarget onClick={onClick} onKeyDown={(event) => event.key === "Escape" && event.preventDefault()}>
            Open
        </ClickTarget>,
    );
    const target = screen.getByRole("button", { name: "Open" });

    fireEvent.keyDown(target, { key: "Enter" });
    fireEvent.keyDown(target, { key: " " });
    fireEvent.keyDown(target, { key: "a" });
    expect(onClick).toHaveBeenCalledTimes(2);

    const handled = vi.fn((event: React.KeyboardEvent) => event.preventDefault());
    cleanup();
    render(
        <ClickTarget as="span" onClick={onClick} onKeyDown={handled}>
            Row
        </ClickTarget>,
    );
    fireEvent.keyDown(screen.getByRole("button", { name: "Row" }), { key: "Enter" });
    expect(handled).toHaveBeenCalledOnce();
    expect(onClick).toHaveBeenCalledTimes(2);
});
