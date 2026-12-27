/** Ordered Discord edits: coalesce text deltas, retain a bounded set of tool transitions. */
export class StaffAILiveUpdates<T> {
    private milestones: T[] = [];
    private latest: T | undefined;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private timerDue = 0;
    private latestFast = false;
    private sending = false;
    private closed = false;
    private failed = false;
    private lastSentAt = 0;
    private lastQueued = '';
    private waiters: Array<() => void> = [];

    constructor(private readonly send: (payload: T) => Promise<unknown>, private readonly intervalMs = 600,
        private readonly onError: (error: unknown) => void = () => {},
        private readonly maxPendingMilestones = 8,
        private readonly progressIntervalMs = intervalMs) {}

    queue(payload: T, milestone = false, progress = false): void {
        if (this.closed || this.failed) return;
        const key = JSON.stringify(payload);
        if (key === this.lastQueued) return;
        this.lastQueued = key;
        if (milestone) {
            this.latest = undefined;
            this.latestFast = false;
            this.milestones.push(payload);
            while (this.milestones.length > Math.max(1, this.maxPendingMilestones)) this.milestones.shift();
        } else {
            this.latest = payload;
            // A timer heartbeat may refresh the snapshot, but may not postpone actual progress.
            this.latestFast ||= progress;
        }
        this.pump();
    }

    /** Wait for the queued snapshot without closing the live reply. */
    async flush(): Promise<boolean> {
        if(this.closed||this.failed) return false;
        if(this.sending||this.milestones.length||this.latest!==undefined) {
            const drained=new Promise<void>(resolve=>this.waiters.push(resolve));
            this.pump();
            await drained;
        }
        return !this.failed&&!this.closed;
    }

    /** Drain actual tool transitions before the caller writes the final response. */
    finish(discardPending = false): Promise<void> {
        this.closed = true;
        this.latest = undefined;
        if (discardPending) this.milestones = [];
        if (!this.sending && !this.milestones.length) {
            if (this.timer) clearTimeout(this.timer);
            this.timer = undefined;
            return Promise.resolve();
        }
        const finished = new Promise<void>(resolve => this.waiters.push(resolve));
        this.pump();
        return finished;
    }

    private pump(): void {
        if (this.sending) return;
        if (!this.milestones.length && this.latest === undefined) {
            for (const resolve of this.waiters.splice(0)) resolve();
            return;
        }
        const now = Date.now();
        const interval = this.latestFast && !this.milestones.length ? this.progressIntervalMs : this.intervalMs;
        const due = this.lastSentAt + interval;
        if (this.timer && this.timerDue === due && due > now) return;
        if (this.timer) clearTimeout(this.timer);
        this.timer = undefined;
        if (due > now) {
            this.timerDue = due;
            this.timer = setTimeout(() => { this.timer = undefined; this.pump(); }, due - now);
            return;
        }
        const milestone = this.milestones.length > 0;
        const payload = milestone ? this.milestones.shift()! : this.latest!;
        if (!milestone) {
            this.latest = undefined;
            this.latestFast = false;
        }
        this.sending = true;
        this.lastSentAt = Date.now();
        void Promise.resolve().then(() => this.send(payload)).catch(error => {
            this.failed = true;
            this.milestones = [];
            this.latest = undefined;
            this.onError(error);
        }).finally(() => { this.sending = false; this.pump(); });
    }
}
