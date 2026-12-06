export interface ILoadOnce<TValue> {
    readonly load: () => Promise<TValue>;
    readonly current: Promise<TValue> | null;
    readonly reset: () => void;
}
export declare const loadOnce: <TValue>(load: () => Promise<TValue>) => ILoadOnce<TValue>;
