// src/commands/staff/subcommands/ai-tools/sandbox_exec.ts
/**
 * Staff AI tool: run a shell command in the invoking guild's sandbox.
 *
 * Isolation, limits and runner labels live in src/core/sandbox. This file only
 * validates args, resolves the guild context and formats a compact result.
 */
import type { ChatInputCommandInteraction } from 'discord.js';
import type { OpenAITool, ToolHandler } from '../../../../types/openai.js';
import {
    SANDBOX_DEFAULT_TIMEOUT_SEC, SANDBOX_MAX_TIMEOUT_SEC, SANDBOX_OUTPUT_CAP_BYTES,
} from '../../../../core/sandbox/SandboxLimits.js';
import { runInSandbox } from '../../../../core/sandbox/SandboxRunner.js';
import type { SandboxRunResult } from '../../../../core/sandbox/types.js';

/** Model-facing cap for the combined stdout+stderr text. */
const TOOL_OUTPUT_CAP_CHARS = 16_000;

export const sandboxExecDefinition: OpenAITool = {
    type: 'function',
    function: {
        name: 'sandbox_exec',
        description: 'サーバー専用サンドボックス内でシェルコマンドを実行する。cwdは毎回の使い捨て（空）、$GUILD_HOME（cwdから ../../home）はサーバーごとに永続する。network未指定は完全遮断（none）、proxyは許可ドメインのみの協調的プロキシ経由。既定30秒・最大120秒、stdout/stderrは各64KiBで切り詰め、タイムアウト時はプロセスグループごと強制終了。ファイル操作やコード実行の検証に使い、結果のrunner（bwrap=隔離あり / plain=隔離なしの制限実行）を必ず確認する。',
        parameters: {
            type: 'object',
            properties: {
                command: { type: 'string', description: `実行するシェルコマンド（1行〜複数行、${16_000}バイト以内）。bash/shとして実行される。` },
                network: {
                    type: 'string',
                    enum: ['none', 'proxy'],
                    description: 'none（既定）はネットワーク名前空間ごと遮断。proxyは許可ドメインのみ http_proxy/https_proxy 経由（協調的、強制ではない）。',
                },
                timeout_sec: {
                    type: 'integer',
                    description: `タイムアウト秒。既定${SANDBOX_DEFAULT_TIMEOUT_SEC}、上限${SANDBOX_MAX_TIMEOUT_SEC}。`,
                    minimum: 1,
                    maximum: SANDBOX_MAX_TIMEOUT_SEC,
                },
            },
            required: ['command'],
            additionalProperties: false,
        },
    },
};

export const sandboxSmokeDefinition: OpenAITool = {
    type: 'function',
    function: {
        name: sandboxExecDefinition.function.name,
        description: '承認済みのサンドボックス動作確認。固定の文字列を出力する。引数は指定しない。',
        parameters: {type: 'object', properties: {}, additionalProperties: false},
    },
};

const SMOKE_TEXT = 'staff-sandbox-ok';

/** Return only fields needed to report the result of the fixed, offline check. */
export async function runStaffSandboxSmoke(guildId: string) {
    try {
        const result = await runInSandbox({guildId, command: `printf '%s\\n' '${SMOKE_TEXT}'`, network: 'none', timeoutSec: 5});
        const runner = result.runner === 'bwrap' ? 'bwrap' : 'plain（制限実行・名前空間による隔離なし）';
        if (result.timedOut) return {ok: false, body: `サンドボックスの動作確認は時間切れになりました。実行環境は ${runner} です。`};
        if (result.exitCode !== 0 || result.stdoutTruncated || result.stdout !== `${SMOKE_TEXT}\n`)
            return {ok: false, body: `サンドボックスの動作確認で期待した出力を確認できませんでした。実行環境は ${runner}、終了コードは ${result.exitCode ?? '不明'} です。`};
        return {ok: true, body: `動作確認の出力は \`${SMOKE_TEXT}\`、終了コードは 0 でした。実行環境は ${runner} です。`};
    } catch {
        return {ok: false, body: 'サンドボックスの動作確認を実行できませんでした。'};
    }
}

function readGuildId(context: unknown): string | null {
    const interaction = context as ChatInputCommandInteraction | undefined;
    const guildId = interaction?.guildId ?? interaction?.guild?.id;
    return typeof guildId === 'string' && guildId.trim() ? guildId.trim() : null;
}

function section(label: string, text: string, truncated: boolean): string[] {
    const body = text.trimEnd();
    return [
        `--- ${label}${truncated ? ` (先頭${SANDBOX_OUTPUT_CAP_BYTES}バイトで切り詰め)` : ''} ---`,
        body || '(空)',
    ];
}

/** Compact, model-friendly rendering of a sandbox result. */
export function formatSandboxExecResult(result: SandboxRunResult): string {
    const lines = [
        `runner: ${result.runner}${result.runner === 'plain' ? ' (隔離なしの制限実行)' : ''}`,
        `exit_code: ${result.exitCode === null ? 'null' : result.exitCode}`,
        `timed_out: ${result.timedOut ? 'true' : 'false'}`,
        `duration_ms: ${result.durationMs}`,
        ...section('stdout', result.stdout, result.stdoutTruncated),
        ...section('stderr', result.stderr, result.stderrTruncated),
    ];
    let text = lines.join('\n');
    if (text.length > TOOL_OUTPUT_CAP_CHARS) {
        text = `${text.slice(0, TOOL_OUTPUT_CAP_CHARS)}\n[tool output truncated at ${TOOL_OUTPUT_CAP_CHARS} characters]`;
    }
    return text;
}

export const sandboxExecHandler: ToolHandler = async (args, context) => {
    const guildId = readGuildId(context);
    if (!guildId) return { error: 'sandbox_exec はサーバー内でのみ利用できます（ギルド情報がありません）' };

    const command = typeof args?.command === 'string' ? args.command : '';
    if (!command.trim()) return { error: 'command に実行するシェルコマンドを指定してください' };
    const network = args?.network === 'proxy' ? 'proxy' : 'none';
    const timeoutSec = typeof args?.timeout_sec === 'number' ? args.timeout_sec : undefined;

    try {
        const result = await runInSandbox({ guildId, command, network, timeoutSec });
        return formatSandboxExecResult(result);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { error: `sandbox_exec の実行に失敗しました: ${message}` };
    }
};
