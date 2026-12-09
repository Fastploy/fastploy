import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { CopyButton } from "./copy-button";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

const writeText = vi.fn<(text: string) => Promise<void>>();

beforeEach(() => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

describe("CopyButton", () => {
    it("copies the value and confirms it", async () => {
        writeText.mockResolvedValue();
        render(<CopyButton value="fp_123" label="API key" />);

        fireEvent.click(screen.getByRole("button", { name: "Copy API key" }));

        await waitFor(() => expect(screen.getByText("API key copied")).toBeTruthy());
        expect(writeText).toHaveBeenCalledWith("fp_123");
        expect(toast.error).not.toHaveBeenCalled();
    });

    it("says so when the browser refuses to copy", async () => {
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        writeText.mockRejectedValue(new DOMException("Write permission denied.", "NotAllowedError"));
        render(<CopyButton value="fp_123" label="API key" />);

        fireEvent.click(screen.getByRole("button", { name: "Copy API key" }));

        await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Unable to copy API key."));
        expect(screen.queryByText("API key copied")).toBeNull();
    });
});
