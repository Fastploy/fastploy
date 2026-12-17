import { act, cleanup, render, screen } from "@testing-library/react";
import { toast } from "sonner";
import { Toaster } from "./sonner";

afterEach(() => {
    act(() => void toast.dismiss());
    cleanup();
});

it("lists toasts of different widths one above the other, none collapsed behind the newest", async () => {
    render(<Toaster />);
    act(
        () => void toast.success("Deploys started for api, web and worker", { description: "Storefront · Production" }),
    );
    act(() => void toast.success("App ID copied"));
    await screen.findByText("App ID copied");
    const toasts = document.querySelectorAll("[data-sonner-toast]");
    expect(toasts).toHaveLength(2);
    for (const listed of toasts) expect(listed.getAttribute("data-expanded")).toBe("true");
    expect(document.querySelector("[data-sonner-toaster]")?.getAttribute("style")).toContain("--gap: 8px");
});
