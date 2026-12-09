import * as z from "zod";
import type { Contract } from "@/shared/api/contract";
import { v1Contracts } from "./v1";

const SCALARS = [z.ZodString, z.ZodNumber, z.ZodBoolean, z.ZodEnum, z.ZodLiteral, z.ZodDate];

/** Before defaults, optionality and transforms. */
function queryValueSchema(schema: z.ZodType): z.ZodType {
    if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable || schema instanceof z.ZodDefault)
        return queryValueSchema(schema.unwrap() as z.ZodType);
    if (schema instanceof z.ZodPipe) return queryValueSchema(schema.in as z.ZodType);
    return schema;
}

function isScalarQueryValue(schema: z.ZodType) {
    const value = queryValueSchema(schema);
    const item = value instanceof z.ZodArray ? queryValueSchema(value.element as z.ZodType) : value;
    return SCALARS.some((scalar) => item instanceof scalar);
}

describe("the contract registries", () => {
    it("give every query only scalars and arrays of scalars, which the typed client can serialise", () => {
        const contracts: Contract[] = Object.values(v1Contracts);
        const compound = contracts.flatMap((contract) =>
            Object.entries(contract.query?.shape ?? {})
                .filter(([, schema]) => !isScalarQueryValue(schema as z.ZodType))
                .map(([name]) => `${contract.method} ${contract.path} ${name}`),
        );
        expect(compound).toEqual([]);
    });

    it("take the largest variables change their schema accepts within their body limit", () => {
        const value = "v".repeat(65_536);
        const variables = Object.fromEntries(
            Array.from({ length: 100 }, (_, index) => [`${"N".repeat(250)}_${index}`, value]),
        );
        const body = { variables };
        for (const contract of [v1Contracts.setAppVariables, v1Contracts.setEnvironmentVariables]) {
            expect(contract.body?.safeParse(body).success).toBe(true);
            expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(contract.maxBodyBytes ?? 1024 * 1024);
        }
    });

    it("tell a scalar query value from a compound one", () => {
        expect(isScalarQueryValue(z.coerce.number().optional())).toBe(true);
        expect(
            isScalarQueryValue(
                z
                    .enum(["true", "false"])
                    .default("false")
                    .transform((v) => v === "true"),
            ),
        ).toBe(true);
        expect(isScalarQueryValue(z.array(z.string()))).toBe(true);
        expect(isScalarQueryValue(z.object({ name: z.string() }))).toBe(false);
        expect(isScalarQueryValue(z.array(z.object({ name: z.string() })))).toBe(false);
    });
});
