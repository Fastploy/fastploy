import { ServiceException } from "@/shared/model/service.exception.model";

function parse(value: string | null | undefined) {
    return /^v?(\d+)\.(\d+)\.(\d+)$/
        .exec(value ?? "")
        ?.slice(1)
        .map(Number);
}

function difference(source: number[], destination: number[]) {
    return source.map((value, index) => value - (destination[index] ?? 0)).find((value) => value !== 0) ?? 0;
}

/** Unknown versions never count as current. */
export function isAtLeast(current: string | undefined, target: string) {
    const source = parse(current);
    const destination = parse(target);
    return Boolean(source && destination && difference(source, destination) >= 0);
}

/** A newer binary counts as current, so maintenance never downgrades it. */
export function needsBinaryUpdate(component: string, current: string | null, target: string) {
    const source = parse(current);
    const destination = parse(target);
    if (!source || !destination) throw new ServiceException(`${component} version cannot be verified.`);
    return difference(source, destination) < 0;
}

/** An unknown version is never updated, nor a newer one. */
export function isOlder(current: string | null, target: string) {
    const source = parse(current);
    const destination = parse(target);
    return Boolean(source && destination && difference(source, destination) < 0);
}
