import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SaveDeployActions } from "./save-deploy-actions";

afterEach(cleanup);

it("prevents overlapping save and deploy submissions and allows retry after completion", async () => {
    let finish: () => void = () => {};
    const save = vi.fn(
        () =>
            new Promise<void>((resolve) => {
                finish = resolve;
            }),
    );
    render(<SaveDeployActions save={save} />);
    const draft = screen.getByRole("button", { name: "Save only" });
    const deploy = screen.getByRole("button", { name: "Save and deploy" });
    fireEvent.click(draft);
    fireEvent.click(deploy);
    expect(save).toHaveBeenCalledExactlyOnceWith(false);
    expect(deploy.hasAttribute("disabled")).toBe(true);
    await act(async () => finish());
    await waitFor(() => expect(deploy.hasAttribute("disabled")).toBe(false));
    fireEvent.click(deploy);
    expect(save).toHaveBeenLastCalledWith(true);
    await act(async () => finish());
});

it("keeps saving available while deploy is blocked", () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<SaveDeployActions save={save} deployDisabled />);
    expect(screen.getByRole("button", { name: "Save only" }).hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("button", { name: "Save and deploy" }).hasAttribute("disabled")).toBe(true);
});
