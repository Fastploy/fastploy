import * as z from "zod";
import { type ContractInput, defineContract, isContract } from "./contract";

const app = z.object({ id: z.string(), name: z.string() });

/** A contract typed as the wide input, as one built at runtime would be, so only the load-time checks see it. */
const loose = (contract: ContractInput) => contract;

describe("defineContract", () => {
    it("returns the contract's method, path and schemas, marked as checked", () => {
        const params = z.object({ appId: z.string() });
        const contract = defineContract({
            surface: "v1",
            method: "GET",
            path: "/apps/:appId",
            summary: "Get app",
            params,
            response: app,
            access: { kind: "resource", resource: "app", param: "appId", level: "read" },
        });

        expect(contract).toMatchObject({ method: "GET", path: "/apps/:appId", params, response: app });
        expect(isContract(contract)).toBe(true);
        expect(Object.keys(contract)).toEqual(["surface", "method", "path", "summary", "params", "response", "access"]);
    });

    it("accepts a path with several parameters when params names each of them", () => {
        const contract = defineContract({
            surface: "v1",
            method: "POST",
            path: "/apps/:appId/deploy/:deploymentId/rollback",
            summary: "Roll back",
            params: z.object({ deploymentId: z.string(), appId: z.string() }),
            response: z.object({ deploymentId: z.string() }),
            access: { kind: "resource", resource: "deployment", param: "deploymentId", level: "deploy" },
        });
        expect(contract.path).toBe("/apps/:appId/deploy/:deploymentId/rollback");
    });

    it("accepts a path without parameters and without params", () => {
        const contract = defineContract({
            surface: "v1",
            method: "GET",
            path: "/apps",
            summary: "List apps",
            response: z.array(app),
            access: { kind: "signedIn" },
        });
        expect("params" in contract).toBe(false);
    });

    it("refuses params whose keys differ from the path's parameters", () => {
        const contract = loose({
            surface: "v1",
            method: "GET",
            path: "/apps/:id",
            summary: "Get app",
            params: z.object({ appId: z.string() }),
            response: app,
            access: { kind: "signedIn" },
        });
        expect(() => defineContract(contract)).toThrow(
            "GET /apps/:id: the path parameters (id) differ from params (appId).",
        );
    });

    it("refuses a path parameter that params leaves out", () => {
        const contract = loose({
            surface: "v1",
            method: "DELETE",
            path: "/apps/:appId",
            summary: "Delete app",
            response: z.undefined(),
            access: { kind: "signedIn" },
        });
        expect(() => defineContract(contract)).toThrow(
            "DELETE /apps/:appId: the path parameters (appId) differ from params ().",
        );
    });

    it("refuses access to a resource named by something other than a path parameter", () => {
        const contract = loose({
            surface: "v1",
            method: "GET",
            path: "/apps/:appId",
            summary: "Get app",
            params: z.object({ appId: z.string() }),
            response: app,
            access: { kind: "resource", resource: "app", param: "projectId", level: "read" },
        });
        expect(() => defineContract(contract)).toThrow(
            "GET /apps/:appId: access names projectId, which is not a path parameter.",
        );
    });
});

describe("isContract", () => {
    it("tells a plain object from a checked contract", () => {
        expect(isContract({ surface: "v1", method: "GET", path: "/apps", summary: "List apps", response: app })).toBe(
            false,
        );
    });
});
