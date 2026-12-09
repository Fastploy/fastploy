import { watchScrollActivity } from "./scroll-activity.utils";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("marks an area while it scrolls and clears the mark once it settles", () => {
    const area = document.createElement("div");
    document.body.append(area);
    const stop = watchScrollActivity(document);

    area.dispatchEvent(new Event("scroll"));
    expect(area.hasAttribute("data-scrolling")).toBe(true);
    vi.advanceTimersByTime(500);
    area.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(500);
    expect(area.hasAttribute("data-scrolling")).toBe(true);
    vi.advanceTimersByTime(400);
    expect(area.hasAttribute("data-scrolling")).toBe(false);

    stop();
    area.dispatchEvent(new Event("scroll"));
    expect(area.hasAttribute("data-scrolling")).toBe(false);
    area.remove();
});

it("marks the root element when the page itself scrolls, and clears every mark when it stops watching", () => {
    const stop = watchScrollActivity(document);
    document.dispatchEvent(new Event("scroll"));
    expect(document.documentElement.hasAttribute("data-scrolling")).toBe(true);
    stop();
    expect(document.documentElement.hasAttribute("data-scrolling")).toBe(false);
});
