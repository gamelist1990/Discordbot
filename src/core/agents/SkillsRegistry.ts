/**
 * Skills registry.
 *
 *   <dataDir>/skills/<name>/SKILL.md
 *
 * SKILL.md starts with a minimal YAML-ish frontmatter block:
 *
 *   ---
 *   name: manga-recommendation
 *   description: 漫画・アニメのおすすめ手順
 *   ---
 *   body...
 *
 * The codebase had no frontmatter helper, so this module parses the two scalar
 * keys it needs instead of adding a YAML dependency.
 */
import fs from 'fs/promises';
import path from 'path';
import { database } from '../persistence/Database.js';

export const SKILLS_DIR_NAME = 'skills';
export const SKILL_FILENAME = 'SKILL.md';
export const SKILL_CATALOG_LIMIT = 50;
export const SKILL_BODY_CHAR_CAP = 8_000;
export const SKILL_BODY_TRUNCATION_MARKER = '\n\n[SKILL.md は文字数上限のため切り詰めました]';

const SAFE_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export interface SkillFrontmatter {
    name: string;
    description: string;
    body: string;
}

export interface SkillSummary {
    name: string;
    description: string;
    dir: string;
}

export interface SkillsOptions {
    /** Override for tests/ops. Defaults to `<dataDir>/skills`. */
    rootDir?: string;
}

export function defaultSkillsRoot(): string {
    return path.join(database.getDataDir(), SKILLS_DIR_NAME);
}

/** Parse `---` frontmatter (name, description) + body. Returns null without frontmatter. */
export function parseSkillDocument(text: string): SkillFrontmatter | null {
    const normalized = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    if (!normalized.startsWith('---\n')) return null;
    const end = normalized.indexOf('\n---', 4);
    if (end < 0) return null;
    const header = normalized.slice(4, end).split('\n');
    const fields: Record<string, string> = {};
    for (const line of header) {
        const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
        if (!match) continue;
        let value = match[2].trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        }
        fields[match[1]] = value;
    }
    const bodyStart = normalized.indexOf('\n', end + 4);
    const body = (bodyStart < 0 ? '' : normalized.slice(bodyStart + 1)).replace(/^\n+/, '');
    return {
        name: (fields.name ?? '').trim(),
        description: (fields.description ?? '').trim(),
        body,
    };
}

function skillPath(rootDir: string, dir: string): string {
    return path.join(path.resolve(rootDir), dir, SKILL_FILENAME);
}

/** Valid skills, sorted by name. Invalid/unparseable directories are skipped. */
export async function listSkills(options: SkillsOptions = {}): Promise<SkillSummary[]> {
    const rootDir = options.rootDir ?? defaultSkillsRoot();
    let entries: string[];
    try {
        entries = (await fs.readdir(rootDir, { withFileTypes: true }))
            .filter(entry => entry.isDirectory() && SAFE_NAME.test(entry.name))
            .map(entry => entry.name);
    } catch {
        return [];
    }
    const skills: SkillSummary[] = [];
    for (const dir of entries) {
        try {
            const text = await fs.readFile(skillPath(rootDir, dir), 'utf8');
            const parsed = parseSkillDocument(text);
            if (!parsed) continue;
            skills.push({
                name: parsed.name || dir,
                description: parsed.description,
                dir,
            });
        } catch { /* a directory without SKILL.md is not a skill */ }
    }
    return skills.sort((a, b) => a.name.localeCompare(b.name));
}

/** One line per skill for agent context, max `limit` entries. */
export function formatSkillCatalog(
    skills: readonly SkillSummary[],
    limit = SKILL_CATALOG_LIMIT,
    descriptionCap = 160,
): string {
    return skills.slice(0, Math.max(0, limit)).map(skill => {
        const description = skill.description.replace(/\s+/g, ' ').trim().slice(0, descriptionCap);
        return description ? `${skill.name} - ${description}` : skill.name;
    }).join('\n');
}

export interface LoadedSkill extends SkillFrontmatter {
    dir: string;
    body: string;
    truncated: boolean;
}

/** Load a skill body by frontmatter name or directory name. Unknown → null. */
export async function loadSkill(
    name: string,
    options: SkillsOptions = {},
): Promise<LoadedSkill | null> {
    const requested = typeof name === 'string' ? name.trim() : '';
    if (!SAFE_NAME.test(requested)) return null;
    const rootDir = options.rootDir ?? defaultSkillsRoot();
    const skills = await listSkills({ rootDir });
    const match = skills.find(skill => skill.name === requested || skill.dir === requested);
    if (!match) return null;
    try {
        const text = await fs.readFile(skillPath(rootDir, match.dir), 'utf8');
        const parsed = parseSkillDocument(text);
        if (!parsed) return null;
        const body = parsed.body.trim();
        if (body.length <= SKILL_BODY_CHAR_CAP) {
            return { ...parsed, dir: match.dir, body, truncated: false };
        }
        const keep = SKILL_BODY_CHAR_CAP - SKILL_BODY_TRUNCATION_MARKER.length;
        return {
            ...parsed,
            dir: match.dir,
            body: body.slice(0, keep) + SKILL_BODY_TRUNCATION_MARKER,
            truncated: true,
        };
    } catch {
        return null;
    }
}

export const EXAMPLE_SKILL_NAME = 'manga-recommendation';
export const EXAMPLE_SKILL = `---
name: ${EXAMPLE_SKILL_NAME}
description: 漫画・アニメのおすすめを、好みのジャンルや雰囲気から検索して簡潔に提案する手順
---

# 漫画・アニメのおすすめ

1. 作品名が分かっている場合は \`search_manga\` / \`search_anime\` の \`query\` にタイトルだけを入れる。\`query\` はタイトル・キーワード検索専用で、好みの説明文は入れない。
2. 好み（恋愛、泣ける、学園、ダーク、日常など）は \`genres\` / \`tags\` に AniList の英語語彙で入れる。例: Romance, Drama, School, Tragedy, Iyashikei。
3. Piccoma で読める作品を優先する。結果の \`piccoma_url\` があればそれを添える。
4. 0件・取得失敗のときは条件を広げて1回だけ再検索する。それでも無ければ「見つからなかった」と正直に伝え、存在しない作品を作らない。
5. 提示はタイトル + 1〜2文のあらすじ + 作品ページ/Piccomaリンクを簡潔に。長い本文を貼らない。

## 出力例

- **作品名**（スコア 85）— あらすじを1〜2文。[作品ページ](url) / [Piccoma](url)
`;

/** Seed the example skill only when no valid skill exists. Returns true when written. */
export async function seedExampleSkillIfEmpty(options: SkillsOptions = {}): Promise<boolean> {
    const rootDir = options.rootDir ?? defaultSkillsRoot();
    if ((await listSkills({ rootDir })).length > 0) return false;
    const dir = path.join(path.resolve(rootDir), EXAMPLE_SKILL_NAME);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(dir, SKILL_FILENAME), EXAMPLE_SKILL, { encoding: 'utf8', mode: 0o600 });
    return true;
}
