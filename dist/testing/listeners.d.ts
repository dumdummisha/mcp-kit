import { type EventEmitter } from 'node:events';
import { type AddressInfo } from 'node:net';
type Listening = EventEmitter & {
    address(): AddressInfo | string | null;
};
export interface ISilentListener {
    port: number;
    connections: () => number;
    close: () => Promise<void>;
}
export declare const boundPort: (server: Listening) => Promise<number>;
export declare const listenSilently: () => Promise<ISilentListener>;
export {};
