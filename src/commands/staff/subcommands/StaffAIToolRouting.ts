/** Intent hints for scheduled research. Foreground Staff AI always exposes the full catalog. */
export function selectStaffToolNames(prompt: string, recentMessages: string[] = []): Set<string> {
    const current = prompt.trim().slice(0, 3000);
    // Short follow-ups often refer to the last question: preserve relevant tool access.
    const followUp = /^(それ|じゃあ|なら|続け|さっき|その|あと|もう一度|お願い|やって|キャンセル|取り消|取消)/.test(current)
        || /^(?:午前|午後|朝|昼|夕方|夜)?\s*[0-9０-９一二三四五六七八九十]{1,3}時/.test(current);
    const preceding = followUp ? recentMessages.slice(-2).join(' ').slice(-800) : '';
    const text = (current + ' ' + preceding).toLowerCase();
    const chosen = new Set<string>();
    if (/計算|数式|平方根|階乗|積分|微分|確率|統計|平均|中央値|標準偏差|分散|対数|三角関数|calculator|calculate|factorial/i.test(text)) {
        chosen.add('calculate_bash');
    }
    // A question mark in casual chat (e.g. '元気？') should not load Web tools.
    if (current.length <= 32
        && /^(やほ|やっほ|こんにちは|おはよ|おやすみ|暇|ひま|元気|ありがとう|ありがと|どうも|ww|草)/i.test(current)
        && !/(検索|調べ|教え|おすすめ|ニュース|天気|何時|歌詞|曲|いつ|いくら|起こ|通知|リマイン|アラーム|予約|スケジュール)/.test(current)) {
        return chosen;
    }

    // When Staff AI is asked about its capabilities, expose the complete tool
    // catalog so the model can describe and use tools beyond web_search/memory.
    if (/ツール|tool|機能|できること|使えるもの|何ができる/i.test(text)) {
        chosen.add('__all__');
    }

    if (/天気|気温|降水|雨|晴れ|雪|台風|気象|forecast|weather/i.test(text)) {
        chosen.add('get_weather');
    }
    if (/今何時|現在時刻|時刻|日付|何曜日|今日何日|time zone|timezone/i.test(text)) {
        chosen.add('get_time');
    }
    if (/起こし|起こして|起こせ|起こす|通知|リマイン|アラーム|予約|スケジュール|remind|alarm|schedule|\d+\s*(?:分|時間|秒)後|時.*(?:知らせ|教えて|調べ|検索|確認|実行|作って|作成|要約|まとめ)/i.test(text)) {
        chosen.add('manage_schedule');
        chosen.add('get_time');
    }
    if (/サーバー.*(人数|状況|状態|オンライン|人いる)|オンライン.*(人数|何人)|メンバー数|server status/i.test(text)) {
        chosen.add('get_server_status');
    }
    if (/ユーザー情報|ユーザー詳細|メンバー情報|プロフィール|ユーザープロフィール|ロール|役職|アイコン|その人の情報/i.test(text)) {
        chosen.add('get_user_details');
    }
    if (/(?:ロール|役職).{0,35}(?:誰|だれ|所属|メンバー|一覧|入って|付いて|持って|何人|人数)|(?:誰|だれ|所属|メンバー|一覧|何人).{0,25}(?:ロール|役職)|<@&\d{17,20}>/i.test(text)) {
        chosen.add('list_role_members');
    }
    if (/アンチチート|anticheat|anti.?cheat|チート判定|違反履歴|処罰|面接室|ban履歴/i.test(text)) {
        chosen.add('get_anticheat_user_profile');
    }
    if (/フレーズ|単語.*(回数|数)|カウント|何回言っ|発言数|何件言っ/i.test(text)) {
        chosen.add('count_phrase_in_channel');
    }
    if (/メッセージリンク|discord\.com\/channels\/|discordapp\.com\/channels\//i.test(text)) {
        chosen.add('fetch_discord_message');
        if (/周辺|前後/.test(text)) chosen.add('fetch_message_link_context');
    }
    if (/チャンネル.*(履歴|発言|ログ)|発言履歴|過去の会話|以前の発言|チャット履歴|ログを調べ/i.test(text)) {
        chosen.add('search_channel_messages');
        chosen.add('search_server_episodes');
        if (/直近|最新の.{0,6}(履歴|発言|ログ)/.test(text)) chosen.add('collect_channel_history');
        chosen.add('fetch_discord_message');
    }
    if (/メモ|memo|覚えて|記録して|保存して|忘れて|思い出し|メモリー|備忘録|昨日|一昨日|先週|過去の出来事|以前の会話|好きなもの|好きな物|趣味|得意|どんな人/i.test(text)) {
        chosen.add('manage_memory');
        chosen.add('search_server_episodes');
    }
    if (/昔|古い|過去|前の|前に|以前|さっき|誰が言っ|いつ言っ|メッセージ.*(検索|探し|調べ)|会話.*(検索|探し|調べ)|発言.*(検索|探し|調べ)/i.test(text)) {
        chosen.add('search_channel_messages');
        chosen.add('search_server_episodes');
        chosen.add('fetch_discord_message');
    }
    if (/出来事|エピソード|事件|騒動|何があった|何が起き|あったっけ|言ったっけ/i.test(text)) {
        chosen.add('search_server_episodes');
        chosen.add('search_channel_messages');
    }
    if (/https?:\/\/|URL|url|ページ|サイト|記事|リンク先|中身を見|本文を見|直接.*(取得|読|フェッチ|fetch)|fetch|フェッチ/i.test(text)) {
        chosen.add('fetch_url');
    }
    if (/(?:ファイル|HTML|Markdown|CSV|JSON|コード|README).{0,20}(?:作成|作って|生成|出力|添付|書いて|保存)|(?:作成|作って|生成|出力|添付).{0,20}(?:ファイル|HTML|Markdown|CSV|JSON|コード|README)/i.test(text)) {
        chosen.add('output_file');
    }
    if (/漫画|マンガ|manga|コミック|comic|少女漫画|少年漫画|青年漫画/i.test(text)) {
        chosen.add('search_manga');
    }
    if (/アニメ|anime|アニメーション|劇場版|ova|テレビアニメ/i.test(text)) {
        chosen.add('search_anime');
    }
    // For research questions keep the actual Endpoint-backed web search available.
    // Casual greetings and chat have no tool schema overhead.
    if (/検索|調べ|探し|教え|説明|について|とは|仕組み|使い方|方法|なぜ|どうして|どこ|いつ|何|なに|誰|だれ|最新|ニュース|由来|意味|特徴|評判|おすすめ|比較|価格|発売|現在の|歌詞|楽曲|曲|アーティスト|ジャンル|music|lyrics|\b(?:what|who|when|where|why|how|explain)\b|^https?:\/\/|[?？]/i.test(text)) {
        chosen.add('web_search');
    }
    // Discord history requests must query Discord, not the public Web by default.
    if (chosen.has('search_channel_messages') && !/ニュース|最新|ウェブ|web|インターネット|https?:\/\/|URL|サイト/i.test(text)) {
        chosen.delete('web_search');
    }
    // Let the model open search results to check the source before answering.
    if (chosen.has('web_search')) chosen.add('fetch_url');
    return chosen;
}
