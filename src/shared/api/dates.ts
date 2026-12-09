import * as z from "zod";
import { stringToDate } from "@/shared/utils/zod.utils";

function mapObjectDates(schema: z.ZodObject, mappedSchemas: WeakMap<z.ZodType, z.ZodType>): z.ZodType {
    const mappedShape = Object.fromEntries(
        Object.entries(schema.shape).map(([key, value]) => [key, mapDates(value, mappedSchemas)]),
    );
    let mappedObject = z.object(mappedShape);
    const catchall = schema._def.catchall;
    if (catchall instanceof z.ZodNever) {
        mappedObject = mappedObject.strict();
    } else if (catchall instanceof z.ZodUnknown) {
        mappedObject = mappedObject.passthrough();
    } else if (catchall) {
        mappedObject = mappedObject.catchall(mapDates(catchall, mappedSchemas));
    }
    return mappedObject;
}

function mapDates(schema: unknown, mappedSchemas: WeakMap<z.ZodType, z.ZodType>): z.ZodType {
    if (!(schema instanceof z.ZodType)) {
        throw new TypeError("Expected a Zod schema while mapping API response dates.");
    }
    const existing = mappedSchemas.get(schema);
    if (existing) return existing;
    const mapped = transformDateSchema(schema, mappedSchemas);
    mappedSchemas.set(schema, mapped);
    return mapped;
}

function transformDateSchema(schema: z.ZodType, mappedSchemas: WeakMap<z.ZodType, z.ZodType>): z.ZodType {
    if (schema instanceof z.ZodDate) {
        return stringToDate;
    }
    if (schema instanceof z.ZodObject) {
        return mapObjectDates(schema, mappedSchemas);
    }
    if (schema instanceof z.ZodArray) {
        return z.array(mapDates(schema.element, mappedSchemas));
    }
    if (schema instanceof z.ZodOptional) {
        return mapDates(schema.unwrap(), mappedSchemas).optional();
    }
    if (schema instanceof z.ZodNullable) {
        return mapDates(schema.unwrap(), mappedSchemas).nullable();
    }
    if (schema instanceof z.ZodDefault) {
        return mapDates(schema._def.innerType, mappedSchemas).default(schema._def.defaultValue);
    }
    if (schema instanceof z.ZodUnion) {
        return z.union(schema._def.options.map((option) => mapDates(option, mappedSchemas)));
    }
    if (schema instanceof z.ZodTuple) {
        const [first, ...rest] = schema._def.items.map((item) => mapDates(item, mappedSchemas));
        const mappedTuple = first ? z.tuple([first, ...rest]) : z.tuple([]);
        return schema._def.rest ? mappedTuple.rest(mapDates(schema._def.rest, mappedSchemas)) : mappedTuple;
    }
    if (schema instanceof z.ZodRecord) {
        return z.record(schema._def.keyType, mapDates(schema._def.valueType, mappedSchemas));
    }
    if (schema instanceof z.ZodLazy) {
        return z.lazy(() => mapDates(schema._def.getter(), mappedSchemas));
    }
    return schema;
}

/** So a response parses the same whether a handler returned Dates or a client reads them back from JSON. */
export function mapDateSchemaToStringDate(schema: unknown): z.ZodType {
    return mapDates(schema, new WeakMap());
}

/** Dates are `string` with format `date-time`. */
export function toJsonSchema(schema: z.ZodType, io: "input" | "output" = "output") {
    return z.toJSONSchema(schema, {
        io,
        unrepresentable: "any",
        override(ctx) {
            if (ctx.zodSchema instanceof z.ZodDate) {
                ctx.jsonSchema.type = "string";
                ctx.jsonSchema.format = "date-time";
            }
            if (ctx.zodSchema === stringToDate) {
                ctx.jsonSchema.type = "string";
                ctx.jsonSchema.format = "date-time";
            }
        },
    });
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function reviveDate(value: unknown) {
    if (typeof value !== "string") return value;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : date;
}

function innerSchema(schema: unknown): unknown {
    if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable || schema instanceof z.ZodDefault)
        return schema.unwrap();
    if (schema instanceof z.ZodLazy) return schema._def.getter();
    if (schema instanceof z.ZodPipe) return schema.in;
    return undefined;
}

function reviveEntries(value: unknown, schemaOf: (key: string) => unknown) {
    if (!isRecord(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, reviveDates(schemaOf(key), item)]));
}

function reviveTuple(schema: z.ZodTuple, value: unknown) {
    if (!Array.isArray(value)) return value;
    return value.map((item, index) => reviveDates(schema._def.items[index] ?? schema._def.rest, item));
}

/** Through the first when it matches none. */
function reviveUnion(schema: z.ZodUnion, value: unknown) {
    const { options } = schema._def;
    const matched = options.find((option) => mapDateSchemaToStringDate(option).safeParse(value).success);
    return reviveDates(matched ?? options[0], value);
}

/**
 * Nothing else is checked or changed: a value the schema does not know, such as a status a newer server added, stays as
 * it came.
 */
export function reviveDates(schema: unknown, value: unknown): unknown {
    if (value === null || value === undefined) return value;
    const inner = innerSchema(schema);
    if (inner) return reviveDates(inner, value);
    if (schema instanceof z.ZodDate) return reviveDate(value);
    if (schema instanceof z.ZodObject) return reviveEntries(value, (key) => schema.shape[key]);
    if (schema instanceof z.ZodRecord) return reviveEntries(value, () => schema._def.valueType);
    if (schema instanceof z.ZodArray)
        return Array.isArray(value) ? value.map((item) => reviveDates(schema.element, item)) : value;
    if (schema instanceof z.ZodTuple) return reviveTuple(schema, value);
    if (schema instanceof z.ZodUnion) return reviveUnion(schema, value);
    return value;
}
