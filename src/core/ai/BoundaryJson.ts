/** Extract the last complete JSON container satisfying an exact protocol schema.
 * Valid containers are consumed whole: objects inside strings, arrays or unrelated
 * envelopes are not independent protocol messages. Surrounding prose stays private. */
export function extractLastObject<T>(raw: string, matches: (value: unknown) => value is T): T | undefined {
    let last: T | undefined;
    for (let start = 0; start < raw.length; start++) {
        if (raw[start] !== '{' && raw[start] !== '[') continue;
        const stack: string[] = [];
        let quoted = false, escaped = false;
        for (let end = start; end < raw.length; end++) {
            const char = raw[end];
            if (quoted) {
                if (escaped) escaped = false;
                else if (char === '\\') escaped = true;
                else if (char === '"') quoted = false;
                continue;
            }
            if (char === '"') quoted = true;
            else if (char === '{' || char === '[') stack.push(char);
            else if (char === '}' || char === ']') {
                if (stack.pop() !== (char === '}' ? '{' : '[')) break;
                if (stack.length) continue;
                try {
                    const value: unknown = JSON.parse(raw.slice(start, end + 1));
                    if (matches(value)) last = value;
                    start = end;
                } catch { /* A malformed fragment must not hide later valid JSON. */ }
                break;
            }
        }
    }
    return last;
}

export function isObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
