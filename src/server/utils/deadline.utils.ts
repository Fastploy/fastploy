/**
 * The work itself goes on unless it stops on a signal; this only frees whoever waits for it, such as a lock or an
 * in-flight flag.
 */
export function withDeadline<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
        timer.unref?.();
    });
    return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}
