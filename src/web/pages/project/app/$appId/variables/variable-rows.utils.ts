/** A value that is one reference and nothing else, such as `${{postgres.DATABASE_URL}}`, as its service and name. */
const REFERENCE = /^\$\{\{\s*([\w-]+)\.(\w+)\s*\}\}$/;

/** The service and variable a value reads, when the value is a reference alone; undefined for any other value. */
export function variableReference(value: string) {
    const match = REFERENCE.exec(value.trim());
    return match ? { service: match[1], name: match[2] } : undefined;
}
