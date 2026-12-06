import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
    AGENT_MD_FILE_CHAR_CAP, AGENT_MD_PROMPT_CHAR_CAP, AGENT_MD_TRUNCATION_MARKER,
    appendGuildAgentNote, appendNoteToAgentDocument, guildAgentMdPath,
    loadGuildAgentMd, readGuildAgentMd, truncateAgentMd,
} from '../src/core/agents/AgentMarkdown.ts';
import { buildGuildAgentContextSections } from '../src/core/agents/AgentContext.ts';
import { seedExampleSkillIfEmpty } from '../src/core/agents/SkillsRegistry.ts';

async function tempRoot(): Promise<string> {
    return fs.mkdtemp(path.join(os.tmpdir(), 'guild-agent-md-'));
}

test('absent Agent.md is a no-op', async () => {
    const root = await tempRoot();
    try {
        assert.equal(await loadGuildAgentMd('123456789012345678', { rootDir: root }), null);
        const read = await readGuildAgentMd('123456789012345678', { rootDir: root });
        assert.equal(read.exists, false);
        assert.equal(read.content, '');
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('loads Agent.md and marks truncation', async () => {
    const root = await tempRoot();
    try {
        const file = guildAgentMdPath('42', root);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, 'あ'.repeat(5_000), 'utf8');

        const loaded = await loadGuildAgentMd('42', { rootDir: root });
        assert.ok(loaded);
        assert.ok(loaded!.length <= AGENT_MD_PROMPT_CHAR_CAP, 'prompt content stays within the cap');
        assert.ok(loaded!.endsWith(AGENT_MD_TRUNCATION_MARKER));
        assert.match(loaded!, /切り詰め/);

        const read = await readGuildAgentMd('42', { rootDir: root, cap: 10_000 });
        assert.equal(read.exists, true);
        assert.equal(read.raw.length, 5_000);
        assert.equal(read.truncated, false);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('truncateAgentMd keeps the marker inside the cap', () => {
    const result = truncateAgentMd('x'.repeat(100), 40);
    assert.equal(result.truncated, true);
    assert.ok(result.content.length <= 40);
    assert.ok(result.content.endsWith(AGENT_MD_TRUNCATION_MARKER));
});

test('first append creates the template with a dated note; later appends stack', async () => {
    const root = await tempRoot();
    const now = Date.UTC(2026, 11, 7, 3, 0, 0); // 2026-12-07 JST
    try {
        const first = await appendGuildAgentNote('42', '初回の運用メモ', { rootDir: root, now });
        assert.equal(first.droppedNotes, 0);
        const file = guildAgentMdPath('42', root);
        const text = await fs.readFile(file, 'utf8');
        assert.match(text, /^# Agent\.md/);
        assert.match(text, /## Notes/);
        assert.match(text, /- 2026-12-07: 初回の運用メモ/);

        await appendGuildAgentNote('42', '2件目', { rootDir: root, now });
        const updated = await fs.readFile(file, 'utf8');
        assert.ok(updated.indexOf('初回の運用メモ') < updated.indexOf('2件目'));
        assert.equal((updated.match(/^- /gm) ?? []).length, 2);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('size cap drops the oldest notes first and reports it', async () => {
    const root = await tempRoot();
    try {
        let document = '# Agent.md — サーバー運用メモ\n\n## Notes\n';
        for (let i = 0; i < 40; i++) {
            document += `- 2026-01-01: note-${String(i).padStart(2, '0')} ${'x'.repeat(500)}\n`;
        }
        const before = document.length;
        assert.ok(before > AGENT_MD_FILE_CHAR_CAP);
        const result = appendNoteToAgentDocument(document, 'newest-note', Date.UTC(2026, 11, 7), AGENT_MD_FILE_CHAR_CAP);
        assert.ok(result.droppedNotes > 0);
        assert.ok(result.content.length <= AGENT_MD_FILE_CHAR_CAP);
        assert.ok(!result.content.includes('note-00'), 'oldest note was dropped');
        assert.ok(result.content.includes('note-39'), 'newest existing note is kept');
        assert.ok(result.content.includes('newest-note'));

        // End-to-end: the handler-facing append writes the trimmed document.
        const file = guildAgentMdPath('42', root);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, document, 'utf8');
        const appended = await appendGuildAgentNote('42', 'integration-note', {
            rootDir: root, now: Date.UTC(2026, 11, 7),
        });
        assert.ok(appended.droppedNotes > 0);
        assert.ok(appended.length <= AGENT_MD_FILE_CHAR_CAP);
        const text = await fs.readFile(file, 'utf8');
        assert.ok(text.includes('integration-note'));
        assert.ok(!text.includes('note-00'));
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('guild id traversal is rejected before touching the filesystem', () => {
    assert.throws(() => guildAgentMdPath('../escape'), /guildId/);
    assert.throws(() => guildAgentMdPath('a/b'), /guildId/);
});

test('combined context is delimited and includes Agent.md plus the skills catalog', async () => {
    const agentsRoot = await tempRoot();
    const skillsRoot = await tempRoot();
    try {
        assert.equal(await buildGuildAgentContextSections({ guildId: '42', agentsRoot, skillsRoot }), '');
        await appendGuildAgentNote('42', '丁寧に案内する', { rootDir: agentsRoot });
        await seedExampleSkillIfEmpty({ rootDir: skillsRoot });
        const context = await buildGuildAgentContextSections({ guildId: '42', agentsRoot, skillsRoot });
        assert.match(context, /<guild-agent-md>/);
        assert.match(context, /丁寧に案内する/);
        assert.match(context, /<\/guild-agent-md>/);
        assert.match(context, /manga-recommendation - /);
        assert.ok(context.indexOf('guild-agent-md') < context.indexOf('manga-recommendation'));
    } finally {
        await fs.rm(agentsRoot, { recursive: true, force: true });
        await fs.rm(skillsRoot, { recursive: true, force: true });
    }
});
