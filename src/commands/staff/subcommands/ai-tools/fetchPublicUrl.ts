import type { OpenAITool } from '../../../../types/openai.js';
import { fetchPublicPage } from '../../../../core/ai/PublicPageReader.js';

export const fetchPublicUrlDefinition: OpenAITool = {
    type: 'function',
    function: {
        name: 'fetch_url',
        description: '公開Webページ・YouTube/Shorts（タイトル・投稿者・概要欄・再生数・長さ）・X/Twitter投稿（投稿者・本文・引用・添付メディア）を取得して読む。JS描画や403の一般ページも自動でHeadless Chromeフォールバック対応。JSONや生ソースはmode:raw。内向きIP・localhost・危険なリダイレクトは拒否。Discordメッセージはfetch_discord_messageを使用。',
        parameters: {
            type: 'object',
            properties: {
                url: { type: 'string', description: '読む公開HTTP/HTTPS URL（YouTube/Shorts・X/TwitterのURLも直接指定可能）' },
                mode: { type: 'string', enum: ['readable', 'raw', 'browser'], description: 'readable（初期値・推奨）はYouTube/X専用取得・HTML本文・JS自動フォールバック、rawは生ソース、browserは強制Chrome描画。' },
            },
            required: ['url'],
        },
    },
};

export const fetchPublicUrlHandler = fetchPublicPage;
