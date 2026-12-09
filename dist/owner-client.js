import { isDeepStrictEqual } from 'node:util';
import { PublicToolError, ToolError } from './errors.js';
import { loadOnce } from './load-once.js';
import { secretFields } from './secret-page.js';
import { assertSignInName, openSignInStore } from './sign-in-store.js';
// The OAuth client the owner registers with a provider (a Google Desktop client, an Atlassian 3LO app), kept in the
// sign-in state of a scope: ~/.<scope>/sign-in/, the server's own or a namespace several servers name to share one
// client, each keeping its own grant bound to the client id. A sign-in's acquire step gets it through `forAttempt`:
// with none stored, or when the login asked to replace it, the sealed page asks the owner for a new one, which is staged
// and stored only once the attempt has signed in with it (consent, exchange and the identity check passed), and only
// over what was stored when the page opened: of two servers setting one up at once, one stores its client and the
// other fails, storing nothing. A failed attempt never replaces a working client.
// The credential slot of the client in its scope's state.
const SLOT = 'oauth-client';
export const ownerClient = ({ scope, label, schema, consolePage, redirectUri, details = [], fields, read, }) => {
    const folder = assertSignInName(scope, 'scope');
    const shutdown = new AbortController();
    const store = loadOnce(() => openSignInStore(folder, shutdown.signal));
    const inFlight = new Set();
    const unreadable = `The stored ${label} is unreadable; sign in with replaceClient true to set up a new one.`;
    const register = redirectUri === undefined ? [] : [`Register this redirect URI with it, exactly: ${redirectUri}`];
    const admit = (work) => {
        if (shutdown.signal.aborted) {
            return Promise.reject(new ToolError(`The ${label} is shutting down.`, 'ABORTED'));
        }
        const running = store.load().then(work);
        const forget = () => void inFlight.delete(running);
        inFlight.add(running);
        running.then(forget, forget);
        return running;
    };
    const parse = (value) => {
        try {
            const parsed = schema.safeParse(JSON.parse(value));
            return parsed.success ? parsed.data : null;
        }
        catch {
            return null;
        }
    };
    // The JSON stored, checked to read back unchanged; the schema's own words stay private.
    const serialize = (client) => {
        const json = JSON.stringify(client);
        const stored = JSON.parse(json);
        const readBack = schema.safeParse(stored);
        if (!readBack.success || !isDeepStrictEqual(readBack.data, stored)) {
            throw new PublicToolError(`The new ${label} does not have the shape the sign-in stores.`, 'INTERNAL_ERROR');
        }
        return json;
    };
    return {
        label,
        scope,
        current: (signIn, target, signal) => admit(async (state) => {
            const stored = await state.read(SLOT, signal);
            if (stored === null) {
                throw signIn.required('AUTH_MISSING', target, `No ${label} is set up; the login sets one up.`);
            }
            const client = parse(stored.value);
            if (client === null) {
                throw signIn.required('AUTH_INVALID', target, unreadable);
            }
            return client;
        }),
        // Only its reads and writes are the client's work, which close waits for; the page waits for the human under the
        // attempt's own signal, which the sign-in's close ends.
        forAttempt: async (ctx) => {
            const stored = await admit((state) => state.read(SLOT, ctx.signal));
            if (stored !== null && !ctx.replaceClient) {
                const client = parse(stored.value);
                if (client === null) {
                    throw new PublicToolError(unreadable, 'AUTH_INVALID');
                }
                return client;
            }
            const replacing = stored === null ? [] : [`This replaces the ${label} set up before, once the sign-in with the new one works.`];
            const values = await secretFields({
                title: label,
                issuerPage: consolePage,
                details: [...details, ...register, ...replacing],
                approve: `Create a ${label} at ${consolePage}${redirectUri === undefined ? '' : ` with the redirect URI ${redirectUri}`}, ` +
                    "enter it in the page that opened in the browser and press Send; the provider's consent screen opens next.",
                fields,
            })(ctx);
            const candidate = read(values);
            const json = serialize(candidate);
            ctx.afterVerify((signal) => admit(async (state) => {
                if (await state.put(SLOT, stored, json, ctx.attemptId, signal)) {
                    return;
                }
                // Another sign-in stored a client first: the same one is no conflict.
                const now = await state.read(SLOT, signal);
                if (now === null || !isDeepStrictEqual(JSON.parse(now.value), JSON.parse(json))) {
                    throw new PublicToolError(`Another sign-in set up a ${label} while this one did, so this one stored nothing; call the login ` +
                        'again to sign in with the one set up.', 'ABORTED');
                }
            }));
            return candidate;
        },
        close: async () => {
            shutdown.abort();
            await Promise.allSettled([...inFlight]);
            const state = await store.current?.catch(() => null);
            store.reset();
            state?.close();
        },
    };
};
