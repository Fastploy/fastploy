import { IconCode, IconRocket } from "@tabler/icons-react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SettingsSections } from "./settings-sections";

afterEach(cleanup);

const sections = [
    { id: "source", title: "Source", icon: <IconCode />, content: <p>Container image</p> },
    { id: "deploy", title: "Deploy", icon: <IconRocket />, content: <p>Start command</p> },
];

const scale = { id: "scale", title: "Scale", icon: <IconRocket />, content: <p>Replicas</p> };

it("filters sections by their rendered text and says when nothing matches", () => {
    render(<SettingsSections sections={sections} />);
    const filter = screen.getByLabelText("Filter settings");

    fireEvent.change(filter, { target: { value: "start COMMAND" } });
    expect(document.getElementById("settings-section-source")?.hidden).toBe(true);
    expect(screen.getByRole("region", { name: "Deploy" }).hidden).toBe(false);
    expect(screen.getByRole("navigation").textContent).toBe("Deploy");

    fireEvent.change(filter, { target: { value: "nothing like this" } });
    expect(screen.getByText("No settings match")).toBeTruthy();
});

const placeAt = (element: HTMLElement, top: number) => {
    element.getBoundingClientRect = () => ({ top }) as DOMRect;
};

it("highlights the section being read, and keeps a picked section while its scroll plays out", () => {
    const { container } = render(
        <div style={{ overflowY: "auto" }}>
            <SettingsSections sections={sections} />
        </div>,
    );
    const scroller = container.firstElementChild as HTMLElement;
    const source = screen.getByRole("region", { name: "Source" });
    const deploy = screen.getByRole("region", { name: "Deploy" });
    placeAt(source, -400);
    placeAt(deploy, 600);
    fireEvent.scroll(scroller);
    expect(screen.getByRole("button", { name: "Source" }).getAttribute("aria-current")).toBe("location");

    placeAt(deploy, 10);
    fireEvent.scroll(scroller);
    expect(screen.getByRole("button", { name: "Deploy" }).getAttribute("aria-current")).toBe("location");

    scroller.scrollTo = vi.fn();
    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    fireEvent.scroll(scroller);
    expect(screen.getByRole("button", { name: "Source" }).getAttribute("aria-current")).toBe("location");
    expect(scroller.scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: "smooth" }));

    fireEvent.wheel(scroller);
    fireEvent.scroll(scroller);
    expect(screen.getByRole("button", { name: "Deploy" }).getAttribute("aria-current")).toBe("location");
});

it("marks the last section once the page is scrolled to its end", () => {
    const { container } = render(
        <div style={{ overflowY: "auto" }}>
            <SettingsSections sections={[scale, ...sections]} filterable={false} />
        </div>,
    );
    const scroller = container.firstElementChild as HTMLElement;
    placeAt(screen.getByRole("region", { name: "Source" }), -100);
    placeAt(screen.getByRole("region", { name: "Deploy" }), 900);
    Object.defineProperties(scroller, {
        scrollTop: { value: 300, configurable: true },
        clientHeight: { value: 700, configurable: true },
        scrollHeight: { value: 1000, configurable: true },
    });
    fireEvent.scroll(scroller);
    expect(screen.getByRole("button", { name: "Deploy" }).getAttribute("aria-current")).toBe("location");
});

it("focuses the filter on / unless someone is typing", () => {
    render(<SettingsSections sections={sections} />);
    fireEvent.keyDown(document.body, { key: "/" });
    expect(document.activeElement).toBe(screen.getByLabelText("Filter settings"));
});

it("drops the filter on short pages", () => {
    render(<SettingsSections sections={sections} filterable={false} />);
    expect(screen.queryByLabelText("Filter settings")).toBeNull();
});

it("draws a section index only for a long or filterable page", () => {
    render(<SettingsSections filterable={false} sections={sections} />);
    expect(screen.queryByRole("navigation", { name: "Settings sections" })).toBeNull();
    cleanup();
    render(<SettingsSections filterable={false} sections={[...sections, scale]} />);
    expect(screen.getByRole("navigation", { name: "Settings sections" })).toBeTruthy();
    cleanup();
    render(<SettingsSections sections={sections} />);
    expect(screen.getByRole("navigation", { name: "Settings sections" })).toBeTruthy();
});

it("lists grouped sections under their label, and scrolls the index itself to the one being read", () => {
    const servers = ["web-1", "web-2", "web-3"].map((name) => ({
        id: name,
        title: name,
        icon: <IconRocket />,
        indexGroup: "Servers",
        content: <p>{name} details</p>,
    }));
    const { container } = render(
        <div style={{ overflowY: "auto" }}>
            <SettingsSections filterable={false} sections={[...sections, ...servers]} />
        </div>,
    );
    const index = screen.getByRole("navigation");
    expect(index.textContent).toBe("SourceDeployServersweb-1web-2web-3");

    // The index shows 40px of 120: web-3, at 80px, lies below its fold until the index scrolls to it.
    const list = index.querySelector("ul") as HTMLUListElement;
    Object.defineProperty(list, "clientHeight", { value: 40 });
    let scrolled = 0;
    Object.defineProperty(list, "scrollTop", {
        get: () => scrolled,
        set: (value: number) => {
            scrolled = value;
        },
    });
    placeAt(list, 0);
    const web3 = screen.getByRole("button", { name: "web-3" });
    placeAt(web3, 80);
    Object.defineProperty(web3, "offsetHeight", { value: 20 });
    const scroller = container.firstElementChild as HTMLElement;
    const regions = [...container.querySelectorAll<HTMLElement>("section")];
    for (const [position, section] of regions.entries()) placeAt(section, position * 500);
    fireEvent.scroll(scroller);
    expect(screen.getByRole("button", { name: "Source" }).getAttribute("aria-current")).toBe("location");
    for (const [position, section] of regions.entries()) placeAt(section, (position - 4) * 500 + 10);
    fireEvent.scroll(scroller);
    expect(web3.getAttribute("aria-current")).toBe("location");
    expect(scrolled).toBe(60);

    // Back at the top, Source sits above the index's fold.
    placeAt(screen.getByRole("button", { name: "Source" }), -60);
    for (const [position, section] of regions.entries()) placeAt(section, position * 500);
    fireEvent.scroll(scroller);
    expect(scrolled).toBe(0);
});

it("marks the App panel's denser sections, where a merged card's description rises less under the title", () => {
    const merged = [{ ...scale, mergeHeading: true }];
    const { unmount } = render(<SettingsSections sections={merged} compact />);
    expect(screen.getByRole("region", { name: "Scale" }).hasAttribute("data-compact")).toBe(true);
    unmount();

    render(<SettingsSections sections={merged} />);
    expect(screen.getByRole("region", { name: "Scale" }).hasAttribute("data-compact")).toBe(false);
});
