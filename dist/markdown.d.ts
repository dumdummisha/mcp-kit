export declare class MarkdownBuilder {
    private readonly lines;
    static readonly create: () => MarkdownBuilder;
    readonly heading: (text: string, level?: 1 | 2 | 3 | 4) => this;
    readonly field: (label: string, value: string) => this;
    readonly text: (content: string) => this;
    readonly blank: () => this;
    readonly separator: () => this;
    readonly bullet: (text: string, indent?: number) => this;
    readonly codeBlock: (content: string, language?: string) => this;
    readonly italic: (text: string) => this;
    readonly build: () => string;
    readonly table: (headers: string[], rows: string[][]) => this;
    private readonly push;
}
