// One load shared by every caller, the shape of setup a server does after it starts serving. A failed attempt is not
// kept, so the next call tries again; a failure that arrives after a reset leaves the attempt that replaced it alone.
export const loadOnce = (load) => {
    let loading = null;
    return {
        load: () => {
            if (loading === null) {
                const attempt = load().catch((error) => {
                    if (loading === attempt) {
                        loading = null;
                    }
                    throw error;
                });
                loading = attempt;
            }
            return loading;
        },
        get current() {
            return loading;
        },
        reset: () => {
            loading = null;
        },
    };
};
