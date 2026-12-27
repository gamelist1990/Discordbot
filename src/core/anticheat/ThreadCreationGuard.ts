import { CacheManager } from '../../utils/CacheManager.js';

interface Creation {
    threadId: string;
    at: number;
}

export interface ThreadCreationDecision {
    violate: boolean;
    shortCount: number;
    longCount: number;
    shortWindowSeconds: number;
    longWindowSeconds: number;
}

const setting = (value: unknown, fallback: number, min: number, max: number) => {
    const num = Number(value);
    return Number.isFinite(num) && num >= min ? Math.min(max, Math.floor(num)) : fallback;
};

/** Only newly-created threads should be passed to this class. */
export class ThreadCreationGuard {
    observe(guildId: string, ownerId: string, threadId: string,
        now: number, config: Record<string, unknown> = {}): ThreadCreationDecision {
        const shortWindowSeconds = setting(config.shortWindowSeconds, 30, 5, 600);
        const shortCreationCount = setting(config.shortCreationCount, 4, 2, 100);
        const longWindowSeconds = setting(config.longWindowSeconds, 120, shortWindowSeconds, 3600);
        const longCreationCount = setting(config.longCreationCount, 8, shortCreationCount, 200);
        const key = 'anticheat:thread-create:v1:' + guildId + ':' + ownerId;
        const records = (CacheManager.get<Creation[]>(key) || [])
            .filter(record => record.at <= now && now - record.at < longWindowSeconds * 1000);
        const alreadyProcessed = records.some(record => record.threadId === threadId);
        if (!alreadyProcessed) records.push({ threadId, at: now });
        CacheManager.set(key, records.slice(-500), longWindowSeconds * 1000 + 1000);
        const shortCount = records.filter(record => now - record.at < shortWindowSeconds * 1000).length;
        const longCount = records.length;
        return {
            violate: !alreadyProcessed && (shortCount >= shortCreationCount || longCount >= longCreationCount),
            shortCount, longCount, shortWindowSeconds, longWindowSeconds
        };
    }
}
