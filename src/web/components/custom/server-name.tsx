import { cn } from "@/web/lib/utils/utils";

/**
 * A Server's name as what may be cut and the ending that tells it from its neighbours: "eu-server-12" is
 * "eu-server" and "-12", the last part after a dash, dot or underscore when it is short.
 */
function serverNameParts(name: string): [head: string, tail: string] {
    const ending = /^(.+?)([-_.][^-_.]{1,6})$/.exec(name);
    return ending ? [ending[1], ending[2]] : [name, ""];
}

/**
 * A Server's name that, when its place is too narrow, cuts in the middle and keeps its ending, so "eu-serv…-1"
 * and "eu-serv…-2" stay two Servers. The whole name is on hover and is what assistive technology reads.
 */
export function ServerName({ name, className }: { name: string; className?: string }) {
    const [head, tail] = serverNameParts(name);
    return (
        <span className={cn("server-name", className)} title={name}>
            <span className="sr-only">{name}</span>
            <span className="head" aria-hidden="true">
                {head}
            </span>
            {tail && (
                <span className="tail" aria-hidden="true">
                    {tail}
                </span>
            )}
        </span>
    );
}
