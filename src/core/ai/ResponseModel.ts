export type ResponseModel =
    | { state: 'unreported'; requested: string }
    | { state: 'verified' | 'alias' | 'mismatch'; requested: string; reported: string };

export class ResponseModelError extends Error {
    constructor() { super('Response model does not match the requested route'); }
}

export function responseModel(requested: string, reported: string | undefined,
    aliases: readonly string[] = []): ResponseModel {
    if (!reported) return { state: 'unreported', requested };
    const state = reported === requested ? 'verified' : aliases.includes(reported) ? 'alias' : 'mismatch';
    return { state, requested, reported };
}
