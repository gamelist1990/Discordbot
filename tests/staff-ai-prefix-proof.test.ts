import test from 'node:test';
import assert from 'node:assert/strict';
import { staffGemmaPrefixProof } from '../src/core/ai/StaffGemmaPrefixScope.ts';
const endpoint='http://100.69.76.52:8080/v1/responses';
const who={guild:'111111111111111111',actor:'222222222222222222',interaction:'333333333333333333'};
const key=Buffer.alloc(32,7);
const proof=(url=endpoint,scope=who,body='{"input":"synthetic"}')=>staffGemmaPrefixProof(url,'POST',body,scope,key,10000,'8'.repeat(32));
test('only the pinned private request is signed and the proof is isolated per interaction',()=>{
    const raw=proof();
    assert.ok(raw);
    const a=raw.split('.');
    assert.equal(a.length,6);
    assert.equal(a[3],proof()!.split('.')[3]);
    assert.notEqual(a[4],proof(endpoint,{...who,interaction:'444444444444444444'})!.split('.')[4]);
    assert.notEqual(a[5],proof(endpoint,who,'{"input":"different"}')!.split('.')[5]);
    assert.equal(proof('http://wrong.example/v1/responses'),null);
    assert.equal(proof(endpoint.replace('/responses','/chat/completions')),null);
    assert.equal(proof(endpoint,{...who,actor:'unverified'}),null);
});

test('Discord scope persists across turns only for the same actor/channel/surface',()=>{
    const scope={...who,channel:'444444444444444444',surface:'chat' as const};
    const session=(s: typeof scope | (Omit<typeof scope,'surface'> & {surface:'staff'}))=>proof(endpoint,s)?.split('.')[4];
    const sid=session(scope);
    assert.ok(sid);
    assert.equal(session({...scope,interaction:'555555555555555555'}),sid);
    assert.notEqual(session({...scope,actor:'555555555555555555'}),sid);
    assert.notEqual(session({...scope,guild:'555555555555555555'}),sid);
    assert.notEqual(session({...scope,channel:'555555555555555555'}),sid);
    assert.notEqual(session({...scope,surface:'staff'}),sid);
    assert.equal(session({...scope,channel:'invalid'}),undefined);
});
