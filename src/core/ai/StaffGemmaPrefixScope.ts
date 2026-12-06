import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';

export type StaffGemmaPrefixScope = {
    readonly actor: string;
    readonly guild: string;
    readonly interaction: string;
    readonly channel?: string;
    readonly surface?: 'staff' | 'chat';
};
const trustedOrigin = 'http://100.69.76.52:8080';
const route = '/v1/responses';
const snowflake = /^\d{17,20}$/;

function secret(): Buffer | null {
    const path=process.env.STAFF_GEMMA_PREFIX_KEYFILE;
    if (!path) return null;
    try {
        const st=statSync(path);
        if(!st.isFile() || (st.mode&0o077) || st.size!==32) return null;
        return readFileSync(path);
    } catch {return null;}
}

/** Sign the final serialized bytes only for the pinned private Gemma route. */
export function staffGemmaPrefixProof(
    url: string, method: string, body: unknown, scope: StaffGemmaPrefixScope | undefined,
    key: Buffer | null = secret(), at: number = Math.floor(Date.now()/1000),
    nonce: string = randomBytes(16).toString('hex'),
): string | null {
    if(!scope || !key || key.length!==32 || url!==trustedOrigin+route || method!=='POST' ||
        typeof body!=='string' || !body || !snowflake.test(scope.actor) ||
        !snowflake.test(scope.guild) || !snowflake.test(scope.interaction) || !/^[a-f0-9]{32}$/u.test(nonce))return null;
    const stable = scope.channel !== undefined || scope.surface !== undefined;
    if(stable && (!scope.channel || !snowflake.test(scope.channel) ||
        (scope.surface !== 'staff' && scope.surface !== 'chat'))) return null;
    const mac=(s:string)=>createHmac('sha256',key).update(s,'utf8').digest('hex');
    const uid=mac('staff-gemma-principal-v1\n'+scope.guild+'\n'+scope.actor);
    // Stable only for the same verified actor, guild, channel/thread and bot
    // surface. The server still compares the exact rendered token prefix.
    const sid=stable
        ? mac(['discord-gemma-session-v2',scope.surface,scope.guild,scope.channel,scope.actor].join('\n'))
        : mac('staff-gemma-session-v1\n'+scope.guild+'\n'+scope.actor+'\n'+scope.interaction);
    const hash=createHash('sha256').update(body,'utf8').digest('hex');
    const sig=mac(['gemma-prefix-v1','a8-staff-bot','POST',route,String(at),nonce,uid,sid,hash].join('\n'));
    return ['v1',at,nonce,uid,sid,sig].join('.');
}
