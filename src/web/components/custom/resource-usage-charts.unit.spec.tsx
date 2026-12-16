import { cleanup, render, screen } from "@testing-library/react";
import { DISK_USAGE_THRESHOLDS } from "@/shared/utils/disk-usage.utils";
import { Table, TableBody, TableRow } from "@/web/components/ui/table";
import { UsageMeterItem } from "./resource-usage-charts";
import ServerResourceUsageCell from "./server-resource-usage-cell";

const GB = 1024 ** 3;
const format = (value: number) => `${Math.round(value / GB)} GB`;

afterEach(cleanup);

it("shows what is used of the capacity", () => {
    render(<UsageMeterItem meter={{ label: "Storage", used: 46 * GB, capacity: 96 * GB, format }} />);

    expect(screen.getByText("48%")).toBeTruthy();
    expect(screen.getByText("46 GB of 96 GB")).toBeTruthy();
});

it("turns a disk amber and red when its Agent nears disk pressure", () => {
    const meter = (used: number) => ({
        label: "Storage",
        used,
        capacity: 100,
        format: String,
        thresholds: DISK_USAGE_THRESHOLDS,
    });
    const { rerender } = render(<UsageMeterItem meter={meter(79)} />);
    expect(screen.getByText("79%").className).not.toContain("text-warn-text");
    rerender(<UsageMeterItem meter={meter(80)} />);
    expect(screen.getByText("80%").className).toContain("text-warn-text");
    rerender(<UsageMeterItem meter={meter(90)} />);
    expect(screen.getByText("90%").className).toContain("text-danger-text");
});

it("reads a Server's storage as used over capacity", () => {
    render(
        <Table>
            <TableBody>
                <TableRow>
                    <ServerResourceUsageCell
                        metric="storage"
                        resource={{
                            name: "test-bed-2",
                            cpuUsage: 0,
                            cpuCapacity: 2,
                            ramUsage: 0,
                            ramCapacity: 1,
                            diskUsageAbsolut: 48 * GB,
                            diskUsageCapacity: 100 * GB,
                        }}
                    />
                </TableRow>
            </TableBody>
        </Table>,
    );

    expect(screen.getByText("48%")).toBeTruthy();
    expect(screen.getByText("48 GB / 100 GB")).toBeTruthy();
});
