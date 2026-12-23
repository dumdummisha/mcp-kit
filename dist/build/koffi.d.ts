export declare const KIT_NATIVE_PACKAGE = "koffi";
export declare const isPackageImport: (path: string, name: string) => boolean;
export declare const removeKoffiCopies: (folder: string) => Promise<void>;
export declare const shipKoffi: (from: string, folder: string, platform: string, arch: string) => Promise<void>;
