/** Hard limits shared by the bwrap and plain runners. */

export const SANDBOX_DEFAULT_TIMEOUT_SEC = 30;
export const SANDBOX_MAX_TIMEOUT_SEC = 120;
/** Per stream (stdout and stderr are capped independently). */
export const SANDBOX_OUTPUT_CAP_BYTES = 64 * 1024;
export const SANDBOX_MAX_COMMAND_BYTES = 16 * 1024;

/**
 * Normalises a caller supplied timeout.
 * Non-numbers, NaN, infinities and non-positive values fall back to the
 * default; everything above the maximum is clamped down.
 */
export function clampTimeoutSec(value?: number | null): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return SANDBOX_DEFAULT_TIMEOUT_SEC;
    return Math.min(Math.max(Math.ceil(value), 1), SANDBOX_MAX_TIMEOUT_SEC);
}

/**
 * Collects child output up to a byte cap. Excess bytes are dropped (the pipe is
 * still drained so the child never blocks) and the truncation flag is sticky.
 */
export class OutputCollector {
    private readonly chunks: Buffer[] = [];
    private size = 0;
    private cut = false;

    constructor(private readonly cap: number = SANDBOX_OUTPUT_CAP_BYTES) {}

    push(chunk: Buffer | string): void {
        if (this.cut) return;
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
        if (buffer.length === 0) return;
        const room = this.cap - this.size;
        if (buffer.length <= room) {
            this.chunks.push(buffer);
            this.size += buffer.length;
            return;
        }
        if (room > 0) {
            this.chunks.push(buffer.subarray(0, room));
            this.size = this.cap;
        }
        this.cut = true;
    }

    get truncated(): boolean { return this.cut; }
    get bytes(): number { return this.size; }

    toString(): string { return Buffer.concat(this.chunks).toString('utf8'); }
}
