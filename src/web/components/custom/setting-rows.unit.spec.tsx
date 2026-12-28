import { cleanup, render, screen } from "@testing-library/react";
import { SettingRow, SettingRows } from "./setting-rows";

afterEach(cleanup);

it("puts each setting's name and what it does before its control, and leaves out a hint there is none of", () => {
    render(
        <SettingRows className="mt-2">
            <SettingRow label="Memory" hint="The most a build may use.">
                <input aria-label="Max memory" />
            </SettingRow>
            <SettingRow label="CPU">
                <input aria-label="Max CPU" />
            </SettingRow>
        </SettingRows>,
    );
    const [memory, cpu] = ["Max memory", "Max CPU"].map((name) => screen.getByLabelText(name).closest(".setting-row"));
    expect(memory?.parentElement).toBe(cpu?.parentElement);
    expect(memory?.parentElement?.className).toBe("list-group mt-2");
    expect(memory?.firstElementChild?.textContent).toBe("MemoryThe most a build may use.");
    expect(memory?.lastElementChild?.className).toBe("setting-control");
    expect(cpu?.firstElementChild?.textContent).toBe("CPU");
    expect(cpu?.querySelector(".setting-hint")).toBeNull();
});
