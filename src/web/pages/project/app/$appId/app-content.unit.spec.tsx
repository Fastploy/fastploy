import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { keys } from "@/shared/api/keys";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import AppContent from "./app-content";

vi.mock("./app-tabs", () => ({ default: () => <input aria-label="Command" /> }));
vi.mock("../../$projectId/project-overview", () => ({ PanelSkeleton: () => <p role="status">Loading</p> }));

afterEach(cleanup);

const input = { params: { appId: "app-1" } };
const reads = [appContracts.getApp, appContracts.getAppSettings];

function show(problem?: ApiProblem) {
    const api = createTestApi();
    if (problem) for (const contract of reads) api.answer(contract, problem);
    // The tabs are not drawn here, so what the reads answered does not matter, only that they did.
    else for (const contract of reads) api.queryClient.setQueryData(keys.of(contract, input), {});
    for (const contract of reads) if (!problem) api.answer(contract, new ApiProblem(500, {}));
    render(<AppContent appId="app-1" />, { wrapper: api.wrapper });
    return api;
}

it("keeps the App's tabs and what was typed in them when a later read fails", async () => {
    const api = show();
    const field = screen.getByRole<HTMLInputElement>("textbox", { name: "Command" });
    fireEvent.change(field, { target: { value: "node server.js" } });
    await act(async () => api.queryClient.invalidateQueries());
    expect(api.calls.map(({ contract }) => contract)).toEqual(expect.arrayContaining(reads));
    expect(screen.getByRole("textbox", { name: "Command" })).toBe(field);
    expect(field.value).toBe("node server.js");
    expect(screen.queryByRole("alert")).toBeNull();
});

it("says why the App could not be read, and reads again both answers it lacks", async () => {
    const api = show(new ApiProblem(500, {}));
    expect(screen.getByRole("status").textContent).toBe("Loading");
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await screen.findByRole("button", { name: "Try again" });
    for (const contract of reads) expect(api.calls.filter((call) => call.contract === contract)).toHaveLength(2);
});
