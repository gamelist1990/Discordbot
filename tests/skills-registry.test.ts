import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
    EXAMPLE_SKILL, EXAMPLE_SKILL_NAME, SKILL_BODY_CHAR_CAP, SKILL_CATALOG_LIMIT,
    formatSkillCatalog, listSkills, loadSkill, parseSkillDocument,
    seedExampleSkillIfEmpty,
} from '../src/core/agents/SkillsRegistry.ts';
import { loadSkillHandler } from '../src/commands/staff/subcommands/ai-tools/load_skill.ts';

async function tempRoot(): Promise<string> {
    return fs.mkdtemp(path.join(os.tmpdir(), 'skills-registry-'));
}

async function writeSkill(root: string, dir: string, text: string): Promise<void> {
    const target = path.join(root, dir);
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, 'SKILL.md'), text, 'utf8');
}

test('frontmatter parser reads name/description and body', () => {
    const parsed = parseSkillDocument([
        '---',
        'name: test-skill',
        'description: "引用符つきの説明"',
        '---',
        '',
        '# Body',
        '手順です。',
    ].join('\n'));
    assert.deepEqual(parsed, {
        name: 'test-skill',
        description: '引用符つきの説明',
        body: '# Body\n手順です。',
    });
    assert.equal(parseSkillDocument('# no frontmatter'), null);
});

test('catalog lists valid skills and caps at 50 lines', async () => {
    const root = await tempRoot();
    try {
        await writeSkill(root, 'beta', '---\nname: beta\ndescription: 2つ目\n---\nbody-b');
        await writeSkill(root, 'alpha', '---\nname: alpha\ndescription: 1つ目\n---\nbody-a');
        await writeSkill(root, 'broken', '# not a skill\n');
        const skills = await listSkills({ rootDir: root });
        assert.deepEqual(skills.map(skill => skill.name), ['alpha', 'beta']);
        assert.equal(formatSkillCatalog(skills), 'alpha - 1つ目\nbeta - 2つ目');

        const many = Array.from({ length: SKILL_CATALOG_LIMIT + 5 }, (_value, index) => ({
            name: `skill-${String(index).padStart(2, '0')}`,
            description: '説明',
            dir: `skill-${index}`,
        }));
        assert.equal(formatSkillCatalog(many).split('\n').length, SKILL_CATALOG_LIMIT);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('loadSkill hits by name or directory, misses unknown names, caps body', async () => {
    const root = await tempRoot();
    try {
        await writeSkill(root, 'dir-name', '---\nname: display-name\ndescription: d\n---\nshort body');
        const byName = await loadSkill('display-name', { rootDir: root });
        assert.equal(byName?.body, 'short body');
        const byDir = await loadSkill('dir-name', { rootDir: root });
        assert.equal(byDir?.body, 'short body');
        assert.equal(await loadSkill('missing', { rootDir: root }), null);
        assert.equal(await loadSkill('../etc', { rootDir: root }), null);

        await writeSkill(root, 'long', `---\nname: long\ndescription: d\n---\n${'z'.repeat(SKILL_BODY_CHAR_CAP + 500)}`);
        const long = await loadSkill('long', { rootDir: root });
        assert.equal(long?.truncated, true);
        assert.ok((long?.body.length ?? 0) <= SKILL_BODY_CHAR_CAP);
        assert.match(long?.body ?? '', /切り詰め/);

        const miss = await loadSkillHandler({ name: 'does-not-exist' });
        assert.match(String((miss as { error?: string }).error), /見つかりません/);
        assert.match(String((miss as { error?: string }).error), /does-not-exist/);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('seed-on-empty writes the example skill once and keeps it parseable', async () => {
    const root = await tempRoot();
    try {
        assert.equal(await seedExampleSkillIfEmpty({ rootDir: root }), true);
        const file = path.join(root, EXAMPLE_SKILL_NAME, 'SKILL.md');
        const text = await fs.readFile(file, 'utf8');
        assert.equal(text, EXAMPLE_SKILL);
        assert.match(text, /search_manga/);
        assert.match(text, /search_anime/);
        assert.match(text, /piccoma/i);
        assert.equal(parseSkillDocument(text)?.name, EXAMPLE_SKILL_NAME);

        const skills = await listSkills({ rootDir: root });
        assert.deepEqual(skills.map(skill => skill.name), [EXAMPLE_SKILL_NAME]);
        assert.equal(await seedExampleSkillIfEmpty({ rootDir: root }), false, 'existing skills are never overwritten');
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});
