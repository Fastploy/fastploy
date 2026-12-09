import * as z from "zod";

/** Under its optionality, default and transforms. */
function takesArray(schema: unknown): boolean {
    if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable || schema instanceof z.ZodDefault)
        return takesArray(schema.unwrap());
    if (schema instanceof z.ZodPipe) return takesArray(schema.in);
    return schema instanceof z.ZodArray;
}

/**
 * The same on the server and in the address bar: a repeated key is an array where the schema takes one, its last value
 * otherwise.
 */
export function queryOf(schema: z.ZodObject | undefined, search: URLSearchParams) {
    const shape = schema?.shape ?? {};
    return Object.fromEntries(
        [...new Set(search.keys())].map((name) => [
            name,
            takesArray(shape[name]) ? search.getAll(name) : search.getAll(name).at(-1),
        ]),
    );
}
