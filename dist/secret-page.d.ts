import { type IAttemptContext } from './sign-in.js';
export declare const SEAL_SOURCE = "const seal = async (config, secret) => {\n  const encoder = new TextEncoder()\n  const raw = Uint8Array.from(atob(config.key), (character) => character.charCodeAt(0))\n  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt'])\n  const iv = crypto.getRandomValues(new Uint8Array(12))\n  const additionalData = encoder.encode(config.attempt + '\\n' + config.purpose)\n  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, encoder.encode(secret))\n  const encode = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)))\n  return { attempt: config.attempt, iv: encode(iv), ciphertext: encode(sealed) }\n}";
declare const INPUT_TYPES: {
    readonly line: 'text';
    readonly secret: 'password';
    readonly file: 'file';
};
export interface ISecretField<TName extends string> {
    readonly name: TName;
    readonly label: string;
    readonly kind: keyof typeof INPUT_TYPES;
    readonly isOptional?: boolean;
    readonly check?: (value: string) => unknown;
}
export interface ISecretFieldsOptions<TName extends string> {
    readonly title: string;
    readonly issuerPage: string;
    readonly details?: readonly string[];
    readonly approve?: string;
    readonly fields: readonly ISecretField<TName>[];
}
export interface ISecretPageOptions {
    readonly label: string;
    readonly issuerPage: string;
}
export declare const secretFields: <TName extends string>({ title, issuerPage, details, approve, fields, }: ISecretFieldsOptions<TName>) => ((ctx: IAttemptContext) => Promise<Record<TName, string>>);
export declare const secretPage: ({ label, issuerPage }: ISecretPageOptions) => ((ctx: IAttemptContext) => Promise<string>);
export declare const maxSecretBytes: (attemptId: string) => number;
export {};
