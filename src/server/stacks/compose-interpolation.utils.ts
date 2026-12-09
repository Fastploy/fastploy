import type { StackIssue } from "@/shared/model/stack.model";

type InterpolationContext = {
    env: Record<string, string>;
    missing: Set<string>;
    issues: StackIssue[];
};
type InterpolationToken = { value: string; nextIndex: number };

function interpolateComposeValue(
    text: string,
    env: Record<string, string>,
    missing: Set<string>,
    issues: StackIssue[],
): string {
    const context = { env, missing, issues };
    let result = "";
    for (let index = 0; index < text.length; ) {
        if (text[index] !== "$") {
            result += text[index++];
            continue;
        }
        const token = readInterpolation(text, index, context);
        result += token.value;
        index = token.nextIndex;
    }
    return result;
}

function readInterpolation(text: string, index: number, context: InterpolationContext): InterpolationToken {
    if (text[index + 1] === "$") return { value: "$", nextIndex: index + 2 };
    if (text[index + 1] !== "{") {
        const match = /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(text.slice(index));
        if (!match) return { value: "$", nextIndex: index + 1 };
        const key = match[1];
        if (!Object.hasOwn(context.env, key)) context.missing.add(key);
        return { value: Object.hasOwn(context.env, key) ? context.env[key] : "", nextIndex: index + match[0].length };
    }
    const end = expressionEnd(text, index + 2);
    if (end === text.length) {
        context.issues.push({
            severity: "ERROR",
            code: "INVALID_INTERPOLATION",
            message: "An environment variable expression is not closed.",
        });
        return { value: "", nextIndex: end };
    }
    return { value: resolveExpression(text.slice(index + 2, end), context), nextIndex: end + 1 };
}

function expressionEnd(text: string, start: number): number {
    let depth = 1;
    for (let end = start; end < text.length; end++) {
        if (text[end] === "{" && text[end - 1] === "$") depth++;
        if (text[end] === "}" && --depth === 0) return end;
    }
    return text.length;
}

function resolveExpression(expression: string, { env, missing, issues }: InterpolationContext): string {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-+?])([\s\S]*))?$/.exec(expression);
    if (!match) {
        issues.push({
            severity: "ERROR",
            code: "INVALID_INTERPOLATION",
            message: "Use a variable name with an optional default or required value.",
        });
        return "";
    }
    const [, key, operator, operand = ""] = match;
    const value = Object.hasOwn(env, key) ? env[key] : undefined;
    const available = value !== undefined && (!operator?.startsWith(":") || value !== "");
    if (operator?.endsWith("+")) return available ? interpolateComposeValue(operand, env, missing, issues) : "";
    if (available) return value;
    if (operator?.endsWith("-")) return interpolateComposeValue(operand, env, missing, issues);
    missing.add(key);
    if (operator?.endsWith("?"))
        issues.push({
            severity: "ERROR",
            code: "MISSING_VARIABLE",
            message: operand || `${key} is required.`,
            path: key,
        });
    return "";
}

/** After YAML parsing, so a variable cannot inject YAML keys or change its type. */
export function interpolateComposeTree(
    value: unknown,
    env: Record<string, string>,
    missing: Set<string>,
    issues: StackIssue[],
): unknown {
    if (typeof value === "string") return interpolateComposeValue(value, env, missing, issues);
    if (Array.isArray(value)) return value.map((item) => interpolateComposeTree(item, env, missing, issues));
    if (value && typeof value === "object")
        return Object.fromEntries(
            Object.entries(value).map(([key, item]) => [key, interpolateComposeTree(item, env, missing, issues)]),
        );
    return value;
}
