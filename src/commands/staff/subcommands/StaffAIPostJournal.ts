import { database } from '../../../core/persistence/Database.js';
import type { AIConversationEntry } from '../../../core/ai/AIConversationHistory.js';
import type { PostApproval } from './StaffAIPostAuthorization.js';
import type { PostDestination } from './StaffAIPostTarget.js';

export type StaffPostReceipt = NonNullable<AIConversationEntry['staffPost']>;
export type Delivery =
    | { status: 'not_sent' }
    | { status: 'dispatching' | 'unknown' }
    | { status: 'sent'; receipt: StaffPostReceipt };

export interface PostTurn {
    id: string;
    operation: string;
    timestamp: number;
    approval: PostApproval;
    destination?: PostDestination;
    replyId?: string;
    approvedDraft?: string;
    effectKey?: string;
    delivery: Delivery;
}

export const POST_CONTINUATION_MS = 10 * 60_000;
const JOURNAL_TTL = 24 * 60 * 60_000;

/** The foreground request queue serializes updates to this member/channel journal. */
export class StaffAIPostJournal {
    private readonly key: string;
    turns: PostTurn[] = [];

    constructor(private readonly guild: string, channel: string, actor: string) {
        this.key = `Guild/${guild}/StaffAI/PostTurns/${channel}/${actor}`;
    }

    async load() {
        const stored = await database.get<PostTurn[]>(this.guild, this.key, []) ?? [];
        this.turns = stored.filter(turn => Date.now() - turn.timestamp < JOURNAL_TTL);
    }

    async save(turn: PostTurn) {
        const turns = [...this.turns.filter(row => row.id !== turn.id), structuredClone(turn)].slice(-48);
        await database.set(this.guild, this.key, turns);
        this.turns = turns;
    }

    completedOperation(operation: string) {
        return this.turns.find(turn => turn.operation === operation && turn.delivery.status !== 'not_sent');
    }

    forContinuation(replyId: string | null, latestConversation: AIConversationEntry | undefined) {
        const turn = replyId ? this.turns.find(item => item.replyId === replyId) : this.turns.at(-1);
        if (!turn || Date.now() - turn.timestamp > POST_CONTINUATION_MS) return undefined;
        if (!replyId && latestConversation && latestConversation.timestamp > turn.timestamp
            && latestConversation.staffReplyMessageId !== turn.replyId) return undefined;
        return this.completedOperation(turn.operation) ?? turn;
    }
}
