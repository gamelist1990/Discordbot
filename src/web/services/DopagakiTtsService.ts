import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { Logger } from "../../utils/Logger.js";

export type BgmStyle =
    | "beatbox-rap"
    | "musical-show"
    | "anime-op"
    | "variety-pop"
    | "lofi-chill"
    | "news-tension"
    | "none";

export type VoiceCastId = "nanami" | "keita" | "mika" | "saki" | "ren" | "daiki" | "ava" | "andrew";
export type VoiceDelivery = "normal" | "rap" | "musical" | "chorus" | "hype" | "chill";

export interface NarrationCue {
    startMs: number;
    endMs: number;
    text: string;
}

export interface SceneAudioTiming {
    id: number;
    audioStartMs: number;
    audioEndMs: number;
    durationMs: number;
    cues: NarrationCue[];
}

export interface SynthesizedShortAudio {
    voice: string;
    bgmStyle: string;
    hasBgm: boolean;
    audioFile: string;
    totalDurationMs: number;
    scenes: SceneAudioTiming[];
}

export interface SceneTtsInput {
    id: number;
    narration: string;
    headline: string;
    caption: string;
    voice?: VoiceCastId | string;
    rate?: string;
    pitch?: string;
    delivery?: VoiceDelivery | string;
}

const TTS_PYTHON = "/home/ubuntu/.local/share/discordbot-tts/bin/python";
const TTS_SCRIPT = path.join(process.cwd(), "scripts", "dopagaki_tts.py");
const VALID_VOICES = new Set<string>(["nanami", "keita", "mika", "saki", "ren", "daiki", "ava", "andrew"]);
const VALID_DELIVERIES = new Set<string>(["normal", "rap", "musical", "chorus", "hype", "chill"]);
const VALID_BGM = new Set<string>(["beatbox-rap", "musical-show", "anime-op", "variety-pop", "lofi-chill", "news-tension", "none"]);

export function dopagakiAudioFilePath(guildId: string, sourceHash: string): string {
    const safeHash = sourceHash.replace(/[^a-zA-Z0-9_-]/g, "");
    return path.join(process.cwd(), "Database", "guilds", guildId, "dopagaki-audio", `${safeHash}.mp3`);
}

export function voiceForMood(mood: string): { voice: VoiceCastId; rate: string; pitch: string; bgmStyle: BgmStyle } {
    switch (mood) {
        case "hype":
        case "chaos":
            return { voice: "keita", rate: "+22%", pitch: "+2Hz", bgmStyle: "anime-op" };
        case "mystery":
            return { voice: "ren", rate: "+16%", pitch: "-2Hz", bgmStyle: "news-tension" };
        case "chill":
        case "wholesome":
            return { voice: "saki", rate: "+14%", pitch: "+0Hz", bgmStyle: "lofi-chill" };
        case "comedy":
        default:
            return { voice: "nanami", rate: "+20%", pitch: "+2Hz", bgmStyle: "variety-pop" };
    }
}

function resolveCastVoice(raw?: string, fallback: VoiceCastId = "nanami"): VoiceCastId {
    if (!raw) return fallback;
    const lower = raw.trim().toLowerCase();
    if (VALID_VOICES.has(lower)) return lower as VoiceCastId;
    for (const v of VALID_VOICES) {
        if (lower.includes(v)) return v as VoiceCastId;
    }
    return fallback;
}

function normalizeRate(raw?: string, fallback = "+20%"): string {
    if (!raw) return fallback;
    const m = raw.trim().match(/^([+-]?\d{1,2})%$/);
    if (!m) return fallback;
    const n = Math.max(-15, Math.min(35, Number(m[1])));
    return `${n >= 0 ? "+" : ""}${n}%`;
}

function normalizePitch(raw?: string, fallback = "+0Hz"): string {
    if (!raw) return fallback;
    const m = raw.trim().match(/^([+-]?\d{1,2})Hz$/i);
    if (!m) return fallback;
    const n = Math.max(-12, Math.min(12, Number(m[1])));
    return `${n >= 0 ? "+" : ""}${n}Hz`;
}

function cleanNarrationForTts(text: string): string {
    return text
        .replace(/[#*_`~<>|｜]/g, " ")
        .replace(/https?:\/\/\S+/g, "")
        .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "")
        .replace(/\s+/g, " ")
        .trim();
}

export async function synthesizeDopagakiAudio(
    guildId: string,
    sourceHash: string,
    mood: string,
    scenes: SceneTtsInput[],
    options: { bgmStyle?: BgmStyle | string; bpm?: number } = {},
): Promise<SynthesizedShortAudio | null> {
    const outputPath = dopagakiAudioFilePath(guildId, sourceHash);
    const defaults = voiceForMood(mood);
    const bgmStyle =
        typeof options.bgmStyle === "string" && VALID_BGM.has(options.bgmStyle.trim().toLowerCase())
            ? options.bgmStyle.trim().toLowerCase()
            : defaults.bgmStyle;
    const bpm = Number.isFinite(Number(options.bpm)) ? Math.max(88, Math.min(164, Math.round(Number(options.bpm)))) : 126;

    const payload = {
        voice: defaults.voice,
        rate: defaults.rate,
        pitch: defaults.pitch,
        gapMs: 45,
        bgmStyle,
        bpm,
        outputPath,
        scenes: scenes.map((s) => {
            const raw = s.narration?.trim() || `${s.headline}。${s.caption}`;
            const deliv =
                typeof s.delivery === "string" && VALID_DELIVERIES.has(s.delivery.trim().toLowerCase())
                    ? s.delivery.trim().toLowerCase()
                    : bgmStyle === "beatbox-rap"
                      ? "rap"
                      : bgmStyle === "musical-show"
                        ? "musical"
                        : "normal";
            return {
                id: s.id,
                text: cleanNarrationForTts(raw) || "つづきを見てみよう。",
                voice: resolveCastVoice(s.voice, defaults.voice),
                rate: normalizeRate(s.rate, defaults.rate),
                pitch: normalizePitch(s.pitch, defaults.pitch),
                delivery: deliv,
            };
        }),
    };

    try {
        await fs.mkdir(path.dirname(outputPath), { recursive: true });
        const stdout = await new Promise<string>((resolve, reject) => {
            const child = spawn(TTS_PYTHON, [TTS_SCRIPT], {
                stdio: ["pipe", "pipe", "pipe"],
            });
            let out = "";
            let err = "";
            const timer = setTimeout(() => {
                child.kill("SIGKILL");
                reject(new Error("dopagaki_tts_timeout"));
            }, 55000);

            child.stdout.on("data", (chunk) => {
                out += chunk.toString();
            });
            child.stderr.on("data", (chunk) => {
                err += chunk.toString();
            });
            child.on("error", (e) => {
                clearTimeout(timer);
                reject(e);
            });
            child.on("close", (code) => {
                clearTimeout(timer);
                if (code === 0) resolve(out.trim());
                else reject(new Error(`tts_exit_${code}: ${err.slice(0, 300)}`));
            });
            child.stdin.write(JSON.stringify(payload));
            child.stdin.end();
        });

        const parsed = JSON.parse(stdout) as {
            ok: boolean;
            voice: string;
            bgmStyle?: string;
            hasBgm?: boolean;
            totalDurationMs: number;
            scenes: SceneAudioTiming[];
        };
        if (!parsed?.ok || !Array.isArray(parsed.scenes)) {
            throw new Error("invalid_tts_output");
        }
        Logger.info(
            `[DopagakiTTS] Synthesized guild=${guildId} hash=${sourceHash} voice=${parsed.voice} bgm=${parsed.bgmStyle} scenes=${parsed.scenes.length} totalMs=${parsed.totalDurationMs}`,
        );
        return {
            voice: parsed.voice,
            bgmStyle: parsed.bgmStyle || bgmStyle,
            hasBgm: Boolean(parsed.hasBgm),
            audioFile: outputPath,
            totalDurationMs: parsed.totalDurationMs,
            scenes: parsed.scenes,
        };
    } catch (err) {
        Logger.warn("[DopagakiTTS] Failed to synthesize neural narration audio:", err instanceof Error ? err.message : err);
        return null;
    }
}

export async function audioFileExists(guildId: string, sourceHash: string): Promise<string | null> {
    const file = dopagakiAudioFilePath(guildId, sourceHash);
    try {
        const st = await fs.stat(file);
        return st.size > 512 ? file : null;
    } catch {
        return null;
    }
}
