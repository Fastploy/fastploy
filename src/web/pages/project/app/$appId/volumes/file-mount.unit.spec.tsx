import { cleanup, render as renderUi, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";

vi.mock("./file-mount-edit-dialog", () => ({
    default: ({ children, fileMount }: { children: React.ReactNode; fileMount?: { content: string } }) => (
        <div data-content={fileMount?.content ?? "new"}>{children}</div>
    ),
}));

import FileMount from "./file-mount";

const mount = { id: "mount-1", appId: "demo-app", containerMountPath: "/etc/app.conf" };
const app = createTestApp({ appFileMounts: [mount] as never }) as unknown as AppExtendedModel;

const render = (ui: ReactElement) => renderUi(ui, { wrapper: createTestApi().wrapper });

afterEach(cleanup);

it("shows readers the mount paths only", () => {
    render(<FileMount app={app} />);

    expect(screen.getByText("/etc/app.conf")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Edit /etc/app.conf" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Add file mount/ })).toBeNull();
});

it("lets writers edit each file with its contents", () => {
    const { container } = render(
        <FileMount
            app={app}
            fileMounts={[{ ...mount, content: "password=1", createdAt: new Date(0), updatedAt: new Date(0) }]}
        />,
    );

    expect(screen.getByRole("button", { name: "Edit /etc/app.conf" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Add file mount/ })).toBeTruthy();
    expect(container.querySelector('[data-content="password=1"]')).toBeTruthy();
});

it("says so in one line when there are no file mounts", () => {
    render(<FileMount app={createTestApp() as unknown as AppExtendedModel} fileMounts={[]} />);
    expect(screen.getByText("No file mounts.")).toBeTruthy();
});
