import type { OpenAIChatManager } from '../../../../core/ai/OpenAIChatManager.js';
import type { OpenAITool, ToolHandler } from '../../../../types/openai.js';
import { statusToolDefinition, statusToolHandler, weatherToolDefinition, weatherToolHandler,
    timeToolDefinition, timeToolHandler, countPhraseToolDefinition, countPhraseToolHandler,
    userInfoToolDefinition, userInfoToolHandler, antiCheatUserProfileDefinition, antiCheatUserProfileHandler,
    collectHistoryDefinition, collectHistoryHandler, fetchMessageLinkDefinition, fetchMessageLinkHandler } from './index.js';
import { webSearchDefinition, webSearchEvidenceHandler } from '../../../../core/ChatAIChannel/tools/webSearchBing.js';
import { staffMemoryDefinition, staffMemoryHandler } from './staff_memory.js';
import { staffScheduleDefinition, staffScheduleHandler } from './schedule.js';
import { staffOutputFileDefinition, staffOutputFileHandler } from './fileOutput.js';
import { findDiscordChannelsDefinition, findDiscordChannelsHandler, listDiscordChannelsDefinition, listDiscordChannelsHandler, searchChannelMessagesDefinition, searchChannelMessagesHandler, fetchDiscordMessageDefinition, fetchDiscordMessageHandler, readDiscordChannelPeriodDefinition, readDiscordChannelPeriodHandler } from './channelSearch.js';
import { searchServerEpisodesDefinition, searchServerEpisodesHandler } from './episodeSearch.js';
import { searchMangaDefinition, searchMangaHandler } from './mangaSearch.js';
import { searchAnimeDefinition, searchAnimeHandler } from './animeSearch.js';
import { fetchPublicUrlDefinition, fetchPublicUrlHandler } from './fetchPublicUrl.js';
import { bashCalculationDefinition, bashCalculationHandler } from './calculate.js';
import { sandboxExecDefinition, sandboxExecHandler } from './sandbox_exec.js';
import { delegateTaskDefinition, delegateTaskHandler } from './delegate_task.js';
import { agentMdDefinition, agentMdHandler } from './agent_md.js';
import { loadSkillDefinition, loadSkillHandler } from './load_skill.js';
import { drawImageToolDefinition, drawImageToolHandler } from './drawing.js';
import { setDrawingSourceImage, clearDrawingSourceImage } from './drawingSource.js';
import { roleMembersToolDefinition, roleMembersToolHandler } from './roleMembers.js';
import {
    deleteMessageToolDefinition, deleteMessageToolHandler,
    timeoutMemberToolDefinition, timeoutMemberToolHandler,
    punishmentScoreToolDefinition, punishmentScoreToolHandler,
    resetPunishmentScoreToolDefinition, resetPunishmentScoreToolHandler,
} from './moderation.js';
import type { StaffModerationPermissions } from './moderation.js';
import { staffToolGuard, type StaffToolAuthority } from '../StaffAIToolAuthority.js';

/** Keep schema constraints, but avoid repeating long examples and system rules on every turn. */
const COMPACT_DESCRIPTIONS: Record<string, string> = {
    web_search: '複数検索元の参照URL、検索スニペット、取得できた本文を返す。出典・日付を確認し、スニペットと本文・失敗を区別する。空結果や同じ検索を繰り返さない。',
    manage_memory: 'dailyはrecall。server_memosは共有メモの検索・一覧・取得・作成・更新・削除。個人プロフィールは保存しない。変更は明示依頼時だけ。記録なしを再試行しない。',
    manage_schedule: '本人の一回限りの予約をcreate/list/cancel。reminderは通知、taskは指定時刻に公開情報の調査・計算・文章生成を実行し本人にメンション。先に調査せず自己完結したtaskを保存。channel_idで別チャンネル可。日時は現在時計と日本時間を基準に、曖昧・過去は確認。保存成功後だけ完了と伝える。',
    calculate_bash: '計算専用Bash。小数・巨大整数はbc -lでscaleを指定（角度はラジアン）。許可形式はechoによる整数演算、printfからbc -lへのパイプ、引用付きbcヒアドキュメント。任意コマンド・ファイル・ネット・Python不可。5秒・128MiBまで。',
    sandbox_exec: 'サーバー専用サンドボックスでシェル実行。cwdは使い捨て（空）、$GUILD_HOME（cwdから../../home）だけサーバーごとに永続。network既定none（カーネル遮断）、proxyは許可ドメインのみの協調プロキシ。既定30秒・最大120秒、出力各64KiB。runnerがplainなら隔離なしの制限実行なので、本物の隔離が必要な処理は成功と断定しない。',
    delegate_task: '自己完結したサブタスクを一階層のサブエージェントへ委任し、要約だけを受け取る。profileはresearch（既定）またはsandbox。独立したサブタスクは1回の応答で並列に呼び出してよい。依頼は目的・対象・完了条件を自己完結で書く。サブエージェントはさらに委任できない。',
    agent_md: 'サーバー運用メモ Agent.md をreadで取得、append_noteで日付付き追記。初回追記はテンプレート作成。全体16000文字上限で、超過時は古いノートから削除。管理者は直接編集も可能。',
    load_skill: 'スキルカタログの名前を指定してSKILL.md本文を取得。手順・語彙・出力形式のガイドとして使う。不明な名前は利用可能一覧を返す。',
    draw_image: 'SVGで画像生成。ユーザーが写真を添付してサムネイル・デコレーション・編集を頼んだ場合は、元画像を残したまま透明SVGを重ねて編集できる。use_source_image=trueで添付写真を編集、falseで新規作成。viewBox付きSVG全文を渡す。投稿結果と視覚レビューで改善を判断。同名は画像を更新する。',
    list_role_members: 'Discordの指定ロールの所属メンバーを名前・ID・アイコンURL付きで取得。ロール名・<@&ID>・ロールIDに対応。メンバーIDが不明でも検索でき、next_afterによる続き取得に対応。',
    fetch_url: '公開URLをNode fetchで取得しHTML本文をMarkdown化。Chrome不要。rawはソース、browserはJS描画が必要な場合だけの任意機能。ローカルIPは禁止。URLは正確に転記。',
    search_server_episodes: '出来事検索: サーバーで起きた出来事の長期記録をキーワード（部分一致）・主体・日付範囲で検索。過去の出来事の確認に使い、生の発言は発言検索で裏を取る。0件は「起きなかった」証拠ではない。',
    search_manga: '好みのジャンル・雰囲気・テーマに合う漫画を検索。タイトル・あらすじ・スコア・話数と作品ページ／Piccoma検索リンクを返す。queryは作品名・キーワード用。雰囲気・テーマ・好みはAniListの語彙（英語）でgenres/tagsへ。query・genres・tagsのうち最低1つを指定。既定でライトノベル除外（include_novelsで含める）。0件は条件を広げて1回だけ再検索する。',
    search_anime: '好みのジャンル・雰囲気・テーマに合うアニメを検索。タイトル・あらすじ・スコア・話数・形式・季節・スタジオと作品ページ／公式配信リンクを返す。queryは作品名・キーワード用。雰囲気・テーマ・好みはAniListの語彙（英語）でgenres/tagsへ。query・genres・tagsのうち最低1つを指定。format/statusで絞り込み可。0件は条件を広げて1回だけ再検索する。',
};

/**
 * Staff AI receives the complete catalog, including on short follow-up requests.
 * Moderation tools are the exception: they are registered ONLY when the caller
 * passes the executor's resolved moderation permissions, and only the tools the
 * executor is actually allowed to use. Callers without an executor context
 * (tests, non-interaction paths) get no moderation tools at all.
 */
export function registerStaffAITools(
    manager: Pick<OpenAIChatManager, 'registerTool'>,
    moderation?: StaffModerationPermissions,
    authority?: StaffToolAuthority,
): Set<string> {
    const moderationTools: Array<[OpenAITool, ToolHandler]> = [];
    if (moderation?.deleteMessage) moderationTools.push([deleteMessageToolDefinition, deleteMessageToolHandler]);
    if (moderation?.timeoutMember) moderationTools.push([timeoutMemberToolDefinition, timeoutMemberToolHandler]);
    if (moderation?.viewPunishmentScore) moderationTools.push([punishmentScoreToolDefinition, punishmentScoreToolHandler]);
    if (moderation?.resetPunishmentScore) moderationTools.push([resetPunishmentScoreToolDefinition, resetPunishmentScoreToolHandler]);
    const tools: Array<[OpenAITool, ToolHandler]> = [
        [statusToolDefinition, statusToolHandler],
        [webSearchDefinition, webSearchEvidenceHandler],
        [weatherToolDefinition, weatherToolHandler],
        [timeToolDefinition, timeToolHandler],
        [countPhraseToolDefinition, countPhraseToolHandler],
        [userInfoToolDefinition, userInfoToolHandler],
        [roleMembersToolDefinition, roleMembersToolHandler],
        [antiCheatUserProfileDefinition, antiCheatUserProfileHandler],
        [collectHistoryDefinition, collectHistoryHandler],
        [fetchMessageLinkDefinition, fetchMessageLinkHandler],
        [staffMemoryDefinition, staffMemoryHandler],
        [staffScheduleDefinition, staffScheduleHandler],
        [findDiscordChannelsDefinition, findDiscordChannelsHandler],
        [listDiscordChannelsDefinition, listDiscordChannelsHandler],
        [searchChannelMessagesDefinition, searchChannelMessagesHandler],
        [searchServerEpisodesDefinition, searchServerEpisodesHandler],
        [searchMangaDefinition, searchMangaHandler],
        [searchAnimeDefinition, searchAnimeHandler],
        [fetchDiscordMessageDefinition, fetchDiscordMessageHandler],
        [readDiscordChannelPeriodDefinition, readDiscordChannelPeriodHandler],
        [fetchPublicUrlDefinition, fetchPublicUrlHandler],
        [staffOutputFileDefinition, staffOutputFileHandler],
        [bashCalculationDefinition, bashCalculationHandler],
        [sandboxExecDefinition, sandboxExecHandler],
        [delegateTaskDefinition, delegateTaskHandler],
        [agentMdDefinition, agentMdHandler],
        [loadSkillDefinition, loadSkillHandler],
        [drawImageToolDefinition, drawImageToolHandler],
        ...moderationTools,
    ];
    const observedMessageIds = new Set<string>();
    const guard = authority && staffToolGuard({...authority, observedMessageIds});
    for (const [definition, handler] of tools) manager.registerTool({
        ...definition,
        function: {...definition.function, description: COMPACT_DESCRIPTIONS[definition.function.name] ?? definition.function.description},
    }, guard ? async(args,context)=>{
        const error = guard(definition.function.name, args);
        if (error) return {ok:false, error};
        if (definition.function.name === 'draw_image' && authority && context && typeof context === 'object') {
            if (args.use_source_image === true) {
                if (!authority.drawingSourceUrl || !setDrawingSourceImage(context,authority.drawingSourceUrl))
                    return 'DRAW_ERROR: 編集元の画像がありません。新規制作ではuse_source_imageをfalseにしてください。';
            } else clearDrawingSourceImage(context);
        }
        const result = await handler(args, context);
        if (definition.function.name === 'collect_channel_history' && result && typeof result === 'object') {
            const history = result as {channel_id?: string; messages?: Array<{id: string}>};
            if (history.channel_id === authority?.channelId)
                for (const message of history.messages ?? []) observedMessageIds.add(message.id);
        }
        return result;
    } : handler);
    return new Set(tools.map(([definition]) => definition.function.name));
}
