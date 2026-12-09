import { cleanup, render, screen } from "@testing-library/react";
import type { StackService } from "@/shared/model/stack.model";
import { StackServiceIdentity } from "./stack-service-details";

describe("StackServiceIdentity", () => {
    afterEach(cleanup);

    it("names a database by its engine and any other service by its type", () => {
        const service = { name: "db" } as StackService;
        render(<StackServiceIdentity service={service} appType="POSTGRES" />);
        expect(screen.getByText("PostgreSQL")).toBeTruthy();
        cleanup();

        render(<StackServiceIdentity service={{ ...service, name: "web" }} />);
        expect(screen.getByText("App")).toBeTruthy();
    });
});
