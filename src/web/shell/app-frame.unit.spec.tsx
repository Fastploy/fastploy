import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { AppFrame, useAppFrame } from "./app-frame";

/** The path the frame opens on, and which media queries match: a phone's, or a window narrower than 1100px. */
const mocks = { path: "/", phone: false, narrow: false };

function Probe() {
    const { rail, toggleSidebar } = useAppFrame();
    return (
        <button type="button" onClick={toggleSidebar}>
            {rail ? "rail" : "full"}
        </button>
    );
}

function renderFrame(collapsed = false, width = 0) {
    return render(
        <AppFrame prefs={{ width, collapsed }} sidebar={<p>panel</p>}>
            <Probe />
        </AppFrame>,
        { wrapper: createTestRouter(mocks.path).wrapper },
    );
}

const state = () => screen.getByRole("button", { name: /^(rail|full)$/ }).textContent;
const frame = (container: HTMLElement) => container.firstChild as HTMLElement;
const handle = () => screen.getByRole("separator", { name: "Resize sidebar" });

beforeEach(() => {
    mocks.path = "/";
    mocks.phone = false;
    mocks.narrow = false;
    for (const name of ["fp-sidebar-collapsed", "fp-sidebar-width"]) {
        // biome-ignore lint/suspicious/noDocumentCookie: expiring the test's own cookies between cases.
        document.cookie = `${name}=; max-age=0; path=/`;
    }
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("1099px") ? mocks.narrow : mocks.phone,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
    }));
});
afterEach(cleanup);

it("folds the sidebar to the rail from the frame, with ⌘B and with [, and remembers it", () => {
    const { container } = renderFrame();
    expect(state()).toBe("full");
    expect(frame(container).getAttribute("data-sidebar")).toBe("full");
    fireEvent.click(screen.getByRole("button", { name: "full" }));
    expect(state()).toBe("rail");
    expect(frame(container).getAttribute("data-sidebar")).toBe("rail");
    expect(document.cookie).toContain("fp-sidebar-collapsed=1");
    fireEvent.keyDown(window, { key: "b", metaKey: true });
    expect(state()).toBe("full");
    expect(document.cookie).toContain("fp-sidebar-collapsed=0");
    fireEvent.keyDown(window, { key: "b", metaKey: true, shiftKey: true });
    expect(state()).toBe("full");
    fireEvent.keyDown(window, { key: "[" });
    expect(state()).toBe("rail");
});

it("leaves [ to a field being typed in", () => {
    render(
        <AppFrame prefs={{ width: 0, collapsed: false }} sidebar={null}>
            <Probe />
            <input aria-label="Name" />
        </AppFrame>,
        { wrapper: createTestRouter(mocks.path).wrapper },
    );
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Name" }), { key: "[" });
    expect(state()).toBe("full");
});

it("starts with the rail in a window under 1100px, until the person opens it", () => {
    mocks.narrow = true;
    renderFrame();
    expect(state()).toBe("rail");
    fireEvent.click(screen.getByRole("button", { name: "rail" }));
    expect(state()).toBe("full");
});

it("starts the Project canvas with the rail without touching the remembered choice", () => {
    mocks.path = "/p1/e1";
    renderFrame(false);
    expect(state()).toBe("rail");
    fireEvent.click(screen.getByRole("button", { name: "rail" }));
    expect(state()).toBe("full");
    expect(document.cookie).not.toContain("fp-sidebar-collapsed");
});

it("starts an App's panel with the rail too, since it opens on the canvas", () => {
    mocks.path = "/p1/e1/a1/settings";
    renderFrame(false);
    expect(state()).toBe("rail");
});

it("keeps the sidebar as remembered on a Stack, which is no canvas", () => {
    mocks.path = "/p1/e1/stacks/s1";
    renderFrame(false);
    expect(state()).toBe("full");
});

it("resizes within its bounds from the keyboard and remembers the width", () => {
    const { container } = renderFrame(false, 999);
    expect(handle().getAttribute("aria-valuenow")).toBe("360");
    fireEvent.keyDown(handle(), { key: "ArrowLeft" });
    expect(handle().getAttribute("aria-valuenow")).toBe("344");
    expect(document.cookie).toContain("fp-sidebar-width=344");
    expect(frame(container).style.getPropertyValue("--sidebar")).toBe("344px");
    fireEvent.keyDown(handle(), { key: "ArrowLeft", shiftKey: true });
    expect(handle().getAttribute("aria-valuenow")).toBe("296");
    fireEvent.keyDown(handle(), { key: "Home" });
    expect(handle().getAttribute("aria-valuenow")).toBe("200");
    // At the narrowest width, one more step folds it to the rail, and the other way opens it again.
    fireEvent.keyDown(handle(), { key: "ArrowLeft" });
    expect(state()).toBe("rail");
    fireEvent.keyDown(handle(), { key: "ArrowRight" });
    expect(state()).toBe("full");
    fireEvent.keyDown(handle(), { key: "End" });
    expect(handle().getAttribute("aria-valuenow")).toBe("360");
    fireEvent.keyDown(handle(), { key: "Enter" });
    expect(state()).toBe("rail");
});

it("resizes by dragging the seam, folds to the rail when dragged past 140px, and resets on a double-click", () => {
    const { container } = renderFrame();
    handle().setPointerCapture = vi.fn();
    fireEvent.pointerMove(handle(), { clientX: 300 });
    expect(handle().getAttribute("aria-valuenow")).toBe("244");
    fireEvent.pointerDown(handle(), { pointerId: 1, button: 0 });
    fireEvent.pointerMove(handle(), { clientX: 300 });
    expect(frame(container).classList.contains("resizing")).toBe(true);
    fireEvent.pointerUp(handle());
    expect(handle().getAttribute("aria-valuenow")).toBe("300");
    expect(document.cookie).toContain("fp-sidebar-width=300");

    fireEvent.pointerDown(handle(), { pointerId: 1, button: 0 });
    fireEvent.pointerMove(handle(), { clientX: 100 });
    expect(state()).toBe("rail");
    fireEvent.pointerUp(handle());
    fireEvent.doubleClick(handle());
    expect(state()).toBe("full");
    expect(handle().getAttribute("aria-valuenow")).toBe("244");
});

it("makes the sidebar a drawer on a phone, opened from the top bar and closed from the scrim", async () => {
    mocks.phone = true;
    const { container } = renderFrame();
    await act(async () => {});
    const sidebar = screen.getByRole("navigation", { name: "Main" });
    expect(state()).toBe("full");
    expect(screen.queryByRole("separator")).toBeNull();
    expect(sidebar.hasAttribute("inert")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "full" }));
    expect(frame(container).classList.contains("drawer-open")).toBe(true);
    expect(sidebar.hasAttribute("inert")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Close navigation" }));
    expect(frame(container).classList.contains("drawer-open")).toBe(false);
    expect(document.cookie).not.toContain("fp-sidebar-collapsed");
});

it("keeps the width a drag had when it ends folded, and ends a drag the browser cancels", () => {
    const { container } = renderFrame(false, 300);
    handle().setPointerCapture = vi.fn();
    fireEvent.pointerDown(handle(), { pointerId: 1, button: 0 });
    fireEvent.pointerMove(handle(), { clientX: 210 });
    fireEvent.pointerMove(handle(), { clientX: 100 });
    fireEvent.pointerUp(handle());
    expect(state()).toBe("rail");
    expect(document.cookie).not.toContain("fp-sidebar-width");
    expect(frame(container).style.getPropertyValue("--sidebar")).toBe("300px");

    fireEvent.pointerDown(handle(), { pointerId: 1, button: 0 });
    fireEvent.pointerCancel(handle());
    expect(frame(container).classList.contains("resizing")).toBe(false);
});

it("gives the open drawer the focus, closes it with Escape and hands the focus back to the menu button", async () => {
    mocks.phone = true;
    render(
        <AppFrame prefs={{ width: 0, collapsed: false }} sidebar={<a href="/projects">Projects</a>}>
            <button type="button" className="menu-toggle" onClick={() => {}}>
                Menu
            </button>
            <Probe />
        </AppFrame>,
        { wrapper: createTestRouter(mocks.path).wrapper },
    );
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "full" }));
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "Projects" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("navigation", { name: "Main" }).hasAttribute("inert")).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Menu" }));
});
