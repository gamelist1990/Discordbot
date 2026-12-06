// src/commands/staff/subcommands/ai-tools/load_skill.ts
/**
 * Staff AI tool: load one SKILL.md body from the skills registry.
 * The catalog itself is injected into agent context; this tool fetches the body.
 */
import type { OpenAITool, ToolHandler } from '../../../../types/openai.js';
import { listSkills, loadSkill } from '../../../../core/agents/SkillsRegistry.js';

export const loadSkillDefinition: OpenAITool = {
    type: 'function',
    function: {
        name: 'load_skill',
        description: 'スキルの本文（SKILL.md）を名前で読み込む。エージェントコンテキストに表示されたスキルカタログの名前を指定する。スキルは手順・語彙・出力形式のガイドであり、ツール結果ではない。存在しない名前の場合は利用可能な名前を返す。',
        parameters: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'スキル名（カタログに表示された名前）。' },
            },
            required: ['name'],
            additionalProperties: false,
        },
    },
};

export const loadSkillHandler: ToolHandler = async (args) => {
    const name = typeof args?.name === 'string' ? args.name.trim() : '';
    if (!name) return { error: 'load_skill: name を指定してください。' };
    const skill = await loadSkill(name);
    if (!skill) {
        const available = (await listSkills()).map(item => item.name);
        return {
            error: available.length > 0
                ? `load_skill: スキル「${name}」は見つかりません。利用可能: ${available.join(', ')}`
                : `load_skill: スキル「${name}」は見つかりません。登録されたスキルはありません。`,
        };
    }
    return skill.body;
};
