// src/core/ai/TextFormToolCall.ts

/**
 * Some models answer a tool turn with a fenced (or bare) JSON block instead of a
 * structured function call:
 *
 *   search_manga を使って探してみるね
 *   ```json
 *   { "tool_name": "search_manga", "params": { "query": "転生 武術" } }
 *   ```
 *
 * This helper recognizes only that exact shape for a tool registered on the
 * request. Anything ambiguous (several JSON objects, extra keys, a JSON value
 * mixed with prose inside the object, an unknown tool) yields null so the caller
 * keeps today's behavior.
 */

export type TextFormToolCall = {
    name: string;
    params: Record<string, unknown>;
    /** Exact source span to remove from the user-visible answer (fence included). */
    raw: string;
    /** Answer text with the converted block removed. */
    remainingText: string;
};

type Candidate = {
    start: number;
    end: number;
    value: unknown;
};

type JsonTextCandidate = Candidate & { text: string };

/** Balanced `{...}` spans that parse as JSON objects, ignoring braces inside strings. */
function scanJsonObjects(text: string): JsonTextCandidate[] {
    const found: JsonTextCandidate[] = [];
    let searchFrom = 0;
    for (let start = text.indexOf('{', searchFrom); start >= 0; start = text.indexOf('{', searchFrom)) {
        let depth = 0;
        let inString = false;
        let escaped = false;
        let end = -1;
        for (let index = start; index < text.length; index++) {
            const character = text[index];
            if (inString) {
                if (escaped) escaped = false;
                else if (character === '\\') escaped = true;
                else if (character === '"') inString = false;
                continue;
            }
            if (character === '"') inString = true;
            else if (character === '{') depth++;
            else if (character === '}') {
                depth--;
                if (depth !== 0) continue;
                end = index + 1;
                const raw = text.slice(start, end);
                try {
                    const value = JSON.parse(raw);
                    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
                        found.push({ start, end, value, text: raw });
                    }
                } catch { /* not JSON: prose braces, template text, ... */ }
                break;
            }
        }
        searchFrom = end > start ? end : start + 1;
    }
    return found;
}

function maskFences(text: string): string {
    return text.replace(/```[^\n`]*\r?\n[\s\S]*?```/g, (fence) => ' '.repeat(fence.length));
}

function fencedCandidates(text: string): JsonTextCandidate[] {
    const candidates: JsonTextCandidate[] = [];
    const pattern = /```[^\n`]*\r?\n([\s\S]*?)```/g;
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
        const body = match[1].trim();
        if (!body.startsWith('{') || !body.endsWith('}')) continue;
        try {
            const value = JSON.parse(body);
            if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
                candidates.push({ start: match.index, end: match.index + match[0].length, value, text: match[0] });
            }
        } catch { /* a fenced non-JSON block is not a tool call */ }
    }
    return candidates;
}

function isExactToolShape(value: unknown, toolNames: readonly string[]): value is {
    tool_name: string; params: Record<string, unknown>;
} {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    if (keys.length !== 2 || keys[0] !== 'params' || keys[1] !== 'tool_name') return false;
    if (typeof record.tool_name !== 'string' || !record.tool_name.trim()) return false;
    if (!toolNames.includes(record.tool_name)) return false;
    const params = record.params;
    return params !== null && typeof params === 'object' && !Array.isArray(params);
}

/**
 * Returns the single unambiguous `{ "tool_name", "params" }` block for a tool
 * registered on this request, or null when anything is ambiguous.
 */
export function extractTextFormToolCall(
    text: string,
    toolNames: readonly string[],
): TextFormToolCall | null {
    if (!text.trim() || toolNames.length === 0) return null;
    const fenced = fencedCandidates(text);
    const bare = scanJsonObjects(maskFences(text));
    const candidates = [...fenced, ...bare];
    // Several JSON objects make the intent ambiguous: do not guess.
    if (candidates.length !== 1) return null;
    const [candidate] = candidates;
    if (!isExactToolShape(candidate.value, toolNames)) return null;

    // Strip the whole fenced block when it was fenced, otherwise just the object.
    const remainingText = ((text.slice(0, candidate.start) + text.slice(candidate.end))
        .replace(/\n{3,}/g, '\n\n')).trim();
    return {
        name: candidate.value.tool_name,
        params: candidate.value.params,
        raw: candidate.text,
        remainingText,
    };
}
