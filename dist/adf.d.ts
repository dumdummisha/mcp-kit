export interface IAdfDocument {
    type: 'doc';
    version: 1;
    content: IAdfNode[];
}
export interface IAdfNode {
    type: string;
    content?: IAdfNode[];
    text?: string;
    attrs?: Record<string, unknown>;
    marks?: IAdfMark[];
}
export interface IAdfMark {
    type: string;
    attrs?: Record<string, unknown>;
}
export declare const markdownToAdf: (markdown: string) => IAdfDocument;
export declare const adfToMarkdown: (adf: IAdfDocument) => string;
