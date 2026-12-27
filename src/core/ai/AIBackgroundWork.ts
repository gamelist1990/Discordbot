import { AsyncLocalStorage } from 'node:async_hooks';

export type AIBackgroundTask = (signal: AbortSignal) => Promise<void>;
export type AIRequestPriority = 'foreground' | 'dot' | 'background';

type QueuedTask = {
    key: string;
    run: AIBackgroundTask;
    controller: AbortController | null;
    rerunAfterCurrent: boolean;
    failures: number;
    waiters: Array<{ resolve: () => void; reject: (error: unknown) => void }>;
};

type QueuedInferenceSlot = {
    priority: AIRequestPriority;
    enqueuedAt: number;
    seq: number;
    grant: () => void;
};

const IDLE_DELAY_MS = 20_000;
const MAX_FAILURE_RETRIES = 3;

// Default to 2 concurrent slots for foreground/dot so user requests never stall behind
// a single in-flight request, while background jobs remain strictly serialized (max 1,
// idle-only start, adaptive NVMe cooldown) so A8 QLC NVMe never saturates.
const DEFAULT_CONCURRENCY = (() => {
    const parsed = Number(process.env.PEX_AI_QUEUE_CONCURRENCY);
    return Number.isFinite(parsed) && parsed >= 1 ? Math.min(8, Math.floor(parsed)) : 2;
})();

// Adaptive NVMe breather cooldown between consecutive background LLM calls.
const BG_COOLDOWN_BASE_MS = (() => {
    const parsed = Number(process.env.PEX_AI_BG_COOLDOWN_MS);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.min(60_000, Math.floor(parsed)) : 3_000;
})();
const BG_SLOW_THRESHOLD_MS = 30_000;
const BG_VERY_SLOW_THRESHOLD_MS = 60_000;
const BG_COOLDOWN_SLOW_MS = 8_000;
const BG_COOLDOWN_MAX_MS = 15_000;

const pendingTasks: QueuedTask[] = [];
const tasksByKey = new Map<string, QueuedTask>();
let activeTask: QueuedTask | null = null;
let activeForegroundRequests = 0;
let idleTimer: ReturnType<typeof setTimeout> | null = null;

// Unified priority FIFO queue (foreground > dot > background).
const slotContext = new AsyncLocalStorage<boolean>();
let maxConcurrentSlots = DEFAULT_CONCURRENCY;
let activeSlots = 0;
let activeBackgroundSlots = 0;
let slotSeq = 0;
const waitingSlots: QueuedInferenceSlot[] = [];

// Adaptive background pacing state.
let nextBackgroundAllowedAt = 0;
let lastBackgroundCooldownMs = BG_COOLDOWN_BASE_MS;
let bgCooldownTimer: ReturnType<typeof setTimeout> | null = null;

function clearIdleTimer(): void {
    if (!idleTimer) return;
    clearTimeout(idleTimer);
    idleTimer = null;
}

function clearBgCooldownTimer(): void {
    if (!bgCooldownTimer) return;
    clearTimeout(bgCooldownTimer);
    bgCooldownTimer = null;
}

function scheduleNext(delayMs = IDLE_DELAY_MS): void {
    if (activeForegroundRequests > 0 || activeSlots > 0 || waitingSlots.length > 0 || activeTask || pendingTasks.length === 0 || idleTimer) return;
    idleTimer = setTimeout(() => {
        idleTimer = null;
        void runNextTask();
    }, delayMs);
    idleTimer.unref?.();
}

function settleTask(task: QueuedTask, error?: unknown): void {
    tasksByKey.delete(task.key);
    for (const waiter of task.waiters.splice(0)) {
        if (error === undefined) waiter.resolve();
        else waiter.reject(error);
    }
}

async function runNextTask(): Promise<void> {
    if (activeForegroundRequests > 0 || activeSlots > 0 || waitingSlots.length > 0 || activeTask) return;
    const task = pendingTasks.shift();
    if (!task) return;

    activeTask = task;
    const controller = new AbortController();
    task.controller = controller;
    let retryDelay = IDLE_DELAY_MS;
    try {
        await task.run(controller.signal);
        if (controller.signal.aborted) {
            task.rerunAfterCurrent = false;
            pendingTasks.unshift(task);
        } else if (task.rerunAfterCurrent) {
            task.rerunAfterCurrent = false;
            task.failures = 0;
            pendingTasks.push(task);
        } else {
            settleTask(task);
        }
    } catch (error) {
        if (controller.signal.aborted) {
            task.rerunAfterCurrent = false;
            pendingTasks.unshift(task);
        } else if (task.failures < MAX_FAILURE_RETRIES) {
            task.rerunAfterCurrent = false;
            task.failures += 1;
            pendingTasks.push(task);
            retryDelay = Math.min(60_000, IDLE_DELAY_MS * (task.failures + 1));
            console.warn(`[AIBackgroundWork] background task failed; retry ${task.failures}/${MAX_FAILURE_RETRIES}: ${task.key}`, error);
        } else {
            console.warn(`[AIBackgroundWork] background task exhausted retries: ${task.key}`, error);
            settleTask(task, error);
        }
    } finally {
        task.controller = null;
        activeTask = null;
        scheduleNext(retryDelay);
    }
}

/** Queue low-priority work and run it only after the AI has been idle for a while. */
export function queueAIBackgroundWork(key: string, run: AIBackgroundTask): Promise<void> {
    const existing = tasksByKey.get(key);
    if (existing) {
        existing.run = run;
        if (existing === activeTask) existing.rerunAfterCurrent = true;
        const promise = new Promise<void>((resolve, reject) => existing.waiters.push({ resolve, reject }));
        return promise;
    }

    const task: QueuedTask = {
        key,
        run,
        controller: null,
        rerunAfterCurrent: false,
        failures: 0,
        waiters: [],
    };
    const promise = new Promise<void>((resolve, reject) => task.waiters.push({ resolve, reject }));
    tasksByKey.set(key, task);
    pendingTasks.push(task);
    scheduleNext();
    return promise;
}

/** Reserve foreground priority while a channel request is being prepared or answered. */
export function beginAIRequestPriority(): () => void {
    activeForegroundRequests += 1;
    clearIdleTimer();
    activeTask?.controller?.abort(new Error('A foreground AI request took priority over background work.'));
    let released = false;
    return () => {
        if (released) return;
        released = true;
        activeForegroundRequests = Math.max(0, activeForegroundRequests - 1);
        pumpWaitingSlots();
        scheduleNext();
    };
}

function canStartBackgroundNow(): boolean {
    if (activeForegroundRequests > 0) return false;
    if (activeSlots > 0 || activeBackgroundSlots > 0) return false;
    return Date.now() >= nextBackgroundAllowedAt;
}

function scheduleBgCooldownPump(): void {
    if (bgCooldownTimer) return;
    if (activeSlots >= maxConcurrentSlots) return;
    const hasBgWaiter = waitingSlots.some(item => item.priority === 'background');
    if (!hasBgWaiter) return;
    const waitMs = Math.max(50, nextBackgroundAllowedAt - Date.now());
    bgCooldownTimer = setTimeout(() => {
        bgCooldownTimer = null;
        pumpWaitingSlots();
    }, waitMs);
    bgCooldownTimer.unref?.();
}

function dequeueNextEligibleSlot(): QueuedInferenceSlot | undefined {
    if (waitingSlots.length === 0) return undefined;
    // Strict priority order: foreground > dot > background; FIFO within each tier.
    const fgIndex = waitingSlots.findIndex(item => item.priority === 'foreground');
    if (fgIndex >= 0) return waitingSlots.splice(fgIndex, 1)[0];

    const dotIndex = waitingSlots.findIndex(item => item.priority === 'dot');
    if (dotIndex >= 0) return waitingSlots.splice(dotIndex, 1)[0];

    if (canStartBackgroundNow()) {
        const bgIndex = waitingSlots.findIndex(item => item.priority === 'background');
        if (bgIndex >= 0) return waitingSlots.splice(bgIndex, 1)[0];
    } else {
        scheduleBgCooldownPump();
    }
    return undefined;
}

function pumpWaitingSlots(): void {
    while (activeSlots < maxConcurrentSlots) {
        const next = dequeueNextEligibleSlot();
        if (!next) break;
        activeSlots += 1;
        if (next.priority === 'background') activeBackgroundSlots += 1;
        next.grant();
    }
}

function recordBackgroundCompletion(elapsedMs: number, failed: boolean): void {
    let cooldown = BG_COOLDOWN_BASE_MS;
    if (failed || elapsedMs >= BG_VERY_SLOW_THRESHOLD_MS) {
        cooldown = BG_COOLDOWN_MAX_MS;
    } else if (elapsedMs >= BG_SLOW_THRESHOLD_MS) {
        cooldown = BG_COOLDOWN_SLOW_MS;
    }
    lastBackgroundCooldownMs = cooldown;
    nextBackgroundAllowedAt = Date.now() + cooldown;
}

function acquireInferenceSlot(priority: AIRequestPriority): Promise<(meta?: { elapsedMs?: number; failed?: boolean }) => void> {
    const canAcquireImmediately =
        priority === 'background'
            ? activeSlots < maxConcurrentSlots && waitingSlots.length === 0 && canStartBackgroundNow()
            : activeSlots < maxConcurrentSlots;

    if (canAcquireImmediately) {
        activeSlots += 1;
        if (priority === 'background') activeBackgroundSlots += 1;
        let released = false;
        return Promise.resolve((meta) => {
            if (released) return;
            released = true;
            releaseInferenceSlot(priority, meta);
        });
    }

    return new Promise<(meta?: { elapsedMs?: number; failed?: boolean }) => void>(resolve => {
        waitingSlots.push({
            priority,
            enqueuedAt: Date.now(),
            seq: ++slotSeq,
            grant: () => {
                let released = false;
                resolve((meta) => {
                    if (released) return;
                    released = true;
                    releaseInferenceSlot(priority, meta);
                });
            },
        });
        if (priority === 'background') {
            scheduleBgCooldownPump();
        }
    });
}

function releaseInferenceSlot(priority: AIRequestPriority, meta?: { elapsedMs?: number; failed?: boolean }): void {
    activeSlots = Math.max(0, activeSlots - 1);
    if (priority === 'background') {
        activeBackgroundSlots = Math.max(0, activeBackgroundSlots - 1);
        recordBackgroundCompletion(meta?.elapsedMs ?? 0, Boolean(meta?.failed));
    }
    clearBgCooldownTimer();
    pumpWaitingSlots();
    if (activeSlots === 0 && waitingSlots.length === 0) {
        scheduleNext();
    }
}

/** Override queue concurrency (primarily for tests). */
export function setAIRequestQueueConcurrency(concurrency: number): void {
    if (Number.isFinite(concurrency) && concurrency >= 1) {
        maxConcurrentSlots = Math.min(8, Math.floor(concurrency));
        pumpWaitingSlots();
    }
}

/** Current snapshot of the unified AI request queue. */
export function getAIRequestQueueSnapshot(): {
    activeSlots: number;
    maxConcurrentSlots: number;
    waitingForeground: number;
    waitingDot: number;
    waitingBackground: number;
    backgroundPending: number;
    backgroundActive: boolean;
    backgroundCooldownMs: number;
} {
    let waitingForeground = 0;
    let waitingDot = 0;
    let waitingBackground = 0;
    for (const item of waitingSlots) {
        if (item.priority === 'foreground') waitingForeground += 1;
        else if (item.priority === 'dot') waitingDot += 1;
        else waitingBackground += 1;
    }
    return {
        activeSlots,
        maxConcurrentSlots,
        waitingForeground,
        waitingDot,
        waitingBackground,
        backgroundPending: pendingTasks.length,
        backgroundActive: activeTask !== null || activeBackgroundSlots > 0,
        backgroundCooldownMs: lastBackgroundCooldownMs,
    };
}

/**
 * Queue all model requests in strict priority FIFO order (foreground > dot > background).
 * - Foreground & dot requests preempt queued background work immediately.
 * - Background requests are strictly serialized (max 1 in-flight, never overlapping foreground/dot)
 *   and paced with an adaptive NVMe breather cooldown so A8 inference speed stays stable.
 * - Re-entrant calls within an already-acquired slot run directly to avoid self-deadlock.
 */
export async function runAIRequestWithPriority<T>(
    priority: AIRequestPriority | undefined,
    run: () => Promise<T>,
): Promise<T> {
    if (priority === 'background') {
        if (slotContext.getStore()) {
            return await run();
        }
        const releaseSlot = await acquireInferenceSlot('background');
        const startedAt = Date.now();
        let failed = false;
        try {
            return await slotContext.run(true, run);
        } catch (err) {
            failed = true;
            throw err;
        } finally {
            releaseSlot({ elapsedMs: Date.now() - startedAt, failed });
        }
    }

    const tier: 'foreground' | 'dot' = priority === 'dot' ? 'dot' : 'foreground';
    const releasePriority = beginAIRequestPriority();
    if (slotContext.getStore()) {
        try {
            return await run();
        } finally {
            releasePriority();
        }
    }

    const releaseSlot = await acquireInferenceSlot(tier);
    try {
        return await slotContext.run(true, run);
    } finally {
        releaseSlot();
        releasePriority();
    }
}
