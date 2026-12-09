import { cleanup, render, screen } from "@testing-library/react";
import type { ComputeServerResourceModel } from "@/shared/model/compute-server-resource.model";

vi.mock("@/web/components/custom/server-resource-usage-cell", () => ({ default: () => <td /> }));
vi.mock("./disk-chart", () => ({ default: () => null }));

import ServerResourcesTable from "./server-resources-table";

const node = (name: string, computeId: string): ComputeServerResourceModel => ({
    name,
    computeId,
    computeName: `Compute ${computeId}`,
    cpuUsage: 1,
    cpuCapacity: 4,
    ramUsage: 1024,
    ramCapacity: 4096,
});

afterEach(cleanup);

it("labels Servers by Compute when all Computes span more than one", () => {
    render(<ServerResourcesTable nodes={[node("a", "one"), node("b", "two")]} />);
    expect(screen.getByRole("columnheader", { name: "Compute" })).toBeTruthy();
    expect(screen.getByText("Compute two")).toBeTruthy();
});

it("drops the Compute column for a selected Compute and shows a note beside the title", () => {
    render(
        <ServerResourcesTable
            nodes={[node("a", "one"), node("b", "two")]}
            selectedComputeId="one"
            note={<span>Couldn't refresh</span>}
        />,
    );
    expect(screen.queryByRole("columnheader", { name: "Compute" })).toBeNull();
    expect(screen.getByText("Couldn't refresh")).toBeTruthy();
});

it("pages more than ten Servers", () => {
    render(<ServerResourcesTable nodes={Array.from({ length: 11 }, (_, index) => node(`server-${index}`, "one"))} />);
    expect(screen.getAllByText(/^server-\d+$/)).toHaveLength(10);
    expect(screen.getByText("Page 1 of 2")).toBeTruthy();
});
