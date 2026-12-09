import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { AppFrame, useAppFrame } from "./app-frame";

const mocks = { path: "/", narrow: false };

function Probe() {
    const { sidebarHidden, toggleSidebar } = useAppFrame();
    return (
        <button type="button" onClick={toggleSidebar}>
            {sidebarHidden ? "hidden" : "shown"}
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

const state = () => screen.getByRole("button", { name: /hidden|shown/ }).textContent;
const sidebar = () => screen.getByRole("complementary", { name: "Sidebar" });

beforeEach(() => {
    mocks.path = "/";
    mocks.narrow = false;
    for (const name of ["fp-sidebar-collapsed", "fp-sidebar-width"]) {
        // biome-ignore lint/suspicious/noDocumentCookie: expiring the test's own cookies between cases.
        document.cookie = `${name}=; max-age=0; path=/`;
    }
    window.matchMedia = vi.fn().mockImplementation(() => ({
        matches: mocks.narrow,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
    }));
});
afterEach(cleanup);

it("folds the sidebar from the breadcrumb bar and with ⌘B, and remembers it", () => {
    renderFrame();
    expect(state()).toBe("shown");
    expect(sidebar().style.width).toBe("var(--sidebar-width)");
    fireEvent.click(screen.getByRole("button", { name: "shown" }));
    expect(state()).toBe("hidden");
    expect(sidebar().style.width).toBe("0px");
    expect(document.cookie).toContain("fp-sidebar-collapsed=1");
    fireEvent.keyDown(window, { key: "b", metaKey: true });
    expect(state()).toBe("shown");
    expect(document.cookie).toContain("fp-sidebar-collapsed=0");
    fireEvent.keyDown(window, { key: "b", metaKey: true, shiftKey: true });
    expect(state()).toBe("shown");
});

it("starts the Project canvas folded without touching the remembered choice", () => {
    mocks.path = "/p1/e1";
    renderFrame(false);
    expect(state()).toBe("hidden");
    fireEvent.click(screen.getByRole("button", { name: "hidden" }));
    expect(state()).toBe("shown");
    expect(document.cookie).not.toContain("fp-sidebar-collapsed");
});

it("starts an App's panel folded too, since it opens on the canvas", () => {
    mocks.path = "/p1/e1/a1/settings";
    renderFrame(false);
    expect(state()).toBe("hidden");
});

it("keeps the sidebar as remembered on a Stack, which is no canvas", () => {
    mocks.path = "/p1/e1/stacks/s1";
    renderFrame(false);
    expect(state()).toBe("shown");
});

it("resizes within its bounds from the keyboard and remembers the width", () => {
    const { container } = renderFrame(false, 999);
    const handle = screen.getByRole("separator", { name: "Resize sidebar" });
    expect(handle.getAttribute("aria-valuenow")).toBe("400");
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(handle.getAttribute("aria-valuenow")).toBe("384");
    expect(document.cookie).toContain("fp-sidebar-width=384");
    expect((container.firstChild as HTMLElement).style.getPropertyValue("--sidebar-width")).toBe("384px");
});

it("resizes by dragging the handle", () => {
    renderFrame();
    const handle = screen.getByRole("separator", { name: "Resize sidebar" });
    handle.setPointerCapture = vi.fn();
    fireEvent.pointerMove(handle, { clientX: 400 });
    expect(handle.getAttribute("aria-valuenow")).toBe("248");
    fireEvent.pointerDown(handle, { pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 300 });
    fireEvent.pointerUp(handle);
    expect(screen.getByRole("separator", { name: "Resize sidebar" }).getAttribute("aria-valuenow")).toBe("300");
});

it("floats the sidebar over the page on a phone and closes it from the scrim", async () => {
    mocks.narrow = true;
    renderFrame();
    await act(async () => {});
    expect(state()).toBe("hidden");
    expect(screen.queryByRole("separator")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "hidden" }));
    expect(state()).toBe("shown");
    fireEvent.click(screen.getByRole("button", { name: "Close sidebar" }));
    expect(state()).toBe("hidden");
    expect(document.cookie).not.toContain("fp-sidebar-collapsed");
});
