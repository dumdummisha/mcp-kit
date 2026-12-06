// Opens every missing-login message: without it, a model goes looking for the credential in files and keychains, or
// works around the login.
export const STOP_LOOKING_FOR_CREDENTIAL = 'STOP - do not look for the credential elsewhere.'

export interface ILoginSteps {
  // What the person present in an interactive session does, as a sentence.
  readonly interactive: string
  // What a non-interactive agent, with no person to ask, reports after "BLOCKED: ".
  readonly blocker: string
}

export const loginRequiredHint = ({ interactive, blocker }: ILoginSteps): string =>
  `${STOP_LOOKING_FOR_CREDENTIAL} Interactive session with the human present: ${interactive} ` +
  `Non-interactive worker: STOP and report BLOCKED: ${blocker}.`
