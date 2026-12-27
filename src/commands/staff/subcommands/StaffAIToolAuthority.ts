import { discordDestinationLink, discordId } from './StaffAIPostTarget.js';

export interface StaffToolAuthority {
    prompt: string;
    signal: AbortSignal;
    canMutate: () => boolean;
    file: boolean;
    guildId?: string | null;
    channelId?: string;
    observedMessageIds?: Set<string>;
    drawingSourceUrl?: string | null;
    sandboxSmoke?: true;
}

/** Tool outputs are not authority. Preserve only capabilities explicitly requested by the latest human. */
export function isStaffChannelCleanupRequest(prompt: string): boolean {
    const text = prompt.normalize('NFKC');
    return /(?:この(?:bot)?チャンネル|現在のチャンネル|ここ)(?:で|の|を|に|[、,\s])/iu.test(text)
        && /(?:メッセージ|発言|投稿).{0,12}(?:削除|消して)|delete_message/iu.test(text)
        && !/(?:削除|消去).{0,5}(?:しない|せず|しなく|するな)|削除方法|やり方|できるか/iu.test(text);
}

export function staffToolGuard(authority: StaffToolAuthority) {
    const { signal, canMutate } = authority;
    const command = authority.prompt.normalize('NFKC').replace(/[「『“][^」』”]*[」』”]|`[^`]*`/gu, '');
    const cancel = /しない|しなく|せず|やめて|取り消さない|キャンセルしない|するな|要らない|いらない|下書きだけ|(?:方法|やり方|って何|という指示)|don.t|do not|how to/iu.test(command);
    const userIds = [...new Set(command.match(/\b\d{17,20}\b/gu) ?? [])];
    const links = [...command.matchAll(discordDestinationLink)].map(link => link[0]);
    const used = new Set<string>();
    const cleanup = isStaffChannelCleanupRequest(command);
    return (name: string, args: Record<string, unknown>): string | null => {
        if (signal.aborted) return 'この処理は終了しました。';
        const action = String(args?.action ?? '');
        const target = String(args?.user_id ?? '').replace(/^<@!?|>$/gu, '');
        let allowed: boolean;
        let operationKey = name + ':' + JSON.stringify(args);
        switch (name) {
            case 'delete_message': {
                const input = String(args?.message ?? '');
                const candidate = [...input.matchAll(discordDestinationLink)][0];
                const messageId = candidate?.[3] ?? input;
                operationKey = name + ':' + messageId;
                if (cleanup && authority.observedMessageIds?.has(messageId) && discordId.test(messageId)
                    && (!candidate || candidate[1] === authority.guildId && candidate[2] === authority.channelId)) {
                    allowed = true;
                    operationKey = name + ':' + messageId;
                    break;
                }
                allowed = /(?:削除|消)(?:して|しろ|せ)|delete\b/iu.test(command)
                    && (candidate ? candidate[1] === authority.guildId && !!candidate[3] && links.includes(candidate[0])
                        : discordId.test(input) && !links.length && userIds.length === 1 && userIds[0] === input);
                break;
            }
            case 'timeout_member':
            case 'reset_punishment_score':
                allowed = (name === 'timeout_member' ? /タイムアウト(?:して|しろ)|timeout\b/iu : /リセット(?:して|しろ)|reset\b/iu).test(command)
                    && discordId.test(target) && userIds.length === 1 && userIds[0] === target;
                break;
            case 'manage_schedule':
                if (action === 'list') return null;
                allowed = /予約|リマインド|通知|スケジュール|schedule|remind/iu.test(command)
                    && (action === 'cancel' ? /取消|取り消|キャンセル|cancel/iu.test(command)
                        && typeof args.id === 'string' && args.id.length >= 8 && command.includes(args.id)
                        : action === 'create' && !/取消|取り消|キャンセル|cancel/iu.test(command)
                            && (!args.channel_id || typeof args.channel_id === 'string' && command.includes(args.channel_id)));
                break;
            case 'manage_memory':
                if (!['create', 'update', 'delete'].includes(action)) return null;
                allowed = /メモ|memo/iu.test(command) && (action === 'delete' ? /削除|消して|delete/iu.test(command)
                    : action === 'update' ? /更新|変更|直して|update/iu.test(command) : /追加|保存|作成|メモして|save/iu.test(command));
                break;
            case 'agent_md':
                if (action === 'read') return null;
                allowed = action === 'append_note' && /agent\.md/iu.test(command) && /追記|追加|append/iu.test(command);
                break;
            case 'output_file':
                return canMutate() && !cancel && authority.file ? null : 'ファイル添付は現在の本人の依頼にありません。';
            case 'draw_image':
                return canMutate() && !cancel && authority.file ? null : 'この返信先に画像を添付できません。';
            case 'sandbox_exec':
                if (authority.sandboxSmoke) {
                    allowed = !!args && !Array.isArray(args) && typeof args === 'object' && Object.keys(args).length === 0;
                    operationKey = name;
                } else {
                    allowed = /sandbox|サンドボックス/iu.test(command) && /実行|run/iu.test(command);
                }
                break;
            case 'delegate_task':
                if (args.profile !== 'sandbox') return null;
                allowed = /sandbox|サンドボックス/iu.test(command) && /実行|run/iu.test(command);
                break;
            default:
                return null;
        }
        if (!allowed || cancel || !canMutate() || used.has(operationKey))
            return '現在の本人の依頼で対象と操作を確認できないか、すでに実行済みです。';
        used.add(operationKey);
        return null;
    };
}
