import { referenceVariable } from "@/shared/utils/reference-variable.utils";
import { variableReference } from "./variable-rows.utils";

it("reads a value that is one reference as its service and name, and any other value as none", () => {
    expect(variableReference(referenceVariable("postgres", "DATABASE_URL"))).toEqual({
        service: "postgres",
        name: "DATABASE_URL",
    });
    expect(variableReference(` ${"$"}{{ environment.NODE_ENV }} `)).toEqual({
        service: "environment",
        name: "NODE_ENV",
    });
    expect(variableReference(`postgres://${referenceVariable("postgres", "HOST")}:5432`)).toBeUndefined();
    expect(variableReference("pk_live_123")).toBeUndefined();
    expect(variableReference("")).toBeUndefined();
});
