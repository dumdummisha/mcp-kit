// Opens every missing-login message: without it, a model goes looking for the credential in files and keychains, or
// works around the login.
export const STOP_LOOKING_FOR_CREDENTIAL = 'STOP - do not look for the credential elsewhere.';
export const loginRequiredHint = ({ interactive, blocker }) => `${STOP_LOOKING_FOR_CREDENTIAL} Interactive session with the human present: ${interactive} ` +
    `Non-interactive worker: STOP and report BLOCKED: ${blocker}.`;
