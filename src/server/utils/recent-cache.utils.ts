/** Keeps the `limit` values used last, in memory. */
export class RecentCache<T> {
    /** Least recently used first. */
    private readonly values = new Map<string, T>();

    constructor(private readonly limit: number) {}

    get(key: string): T | undefined {
        const value = this.values.get(key);
        if (value !== undefined) this.set(key, value);
        return value;
    }

    set(key: string, value: T) {
        this.values.delete(key);
        this.values.set(key, value);
        for (const oldest of this.values.keys()) {
            if (this.values.size <= this.limit) return;
            this.values.delete(oldest);
        }
    }
}
