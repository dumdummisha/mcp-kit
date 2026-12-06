export declare const STOP_LOOKING_FOR_CREDENTIAL = "STOP - do not look for the credential elsewhere.";
export interface ILoginSteps {
    readonly interactive: string;
    readonly blocker: string;
}
export declare const loginRequiredHint: ({ interactive, blocker }: ILoginSteps) => string;
