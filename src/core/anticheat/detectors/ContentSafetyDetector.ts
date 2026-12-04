import { createHash } from "node:crypto";
import type { Message } from "discord.js";
import { config } from "../../../config.js";
import type { Detector, DetectionContext, DetectionResult } from "../types.js";
import {
  resolveContentMedia,
  prepareContentMedia,
  extractContentUrls,
} from "../ContentMedia.js";
import {
  ContentVerdictCache,
  similarityInput,
} from "../ContentVerdictCache.js";
import { getMediaAttachments, isVisualAttachment } from "./MediaSafetyUtils.js";
import { normalizeContentExplanation } from "../ContentExplanation.js";
import { contentFailureReason } from "../ContentScanFailure.js";
import { Logger } from "../../../utils/Logger.js";
import { loadContentConversationContext } from "../ContentConversationContext.js";
import { classifyWithLfm, withContentBatchScope, buildLfmInstructions, LFM3_MODEL } from "../LfmContentClassifier.js";
import { getEffectiveContent, getForwardedSnapshots } from "../ForwardedContent.js";

export const CONTENT_CATEGORIES = [
  "suggestive",
  "explicit",
  "harassment",
  "hate",
  "threat",
  "violence",
] as const;
export type ContentCategory = (typeof CONTENT_CATEGORIES)[number];
export type ContentVerdict = Record<ContentCategory, number> & {
  spam?: number;
  explanation?: string;
  suggestedPoints?: number;
  pointsReason?: string;
  customRuleViolations?: string[];
};
export interface ContentScoringPolicy {
  maxPoints: number;
  categories: ContentCategory[];
  fallbackPoints?: number;
}
export const SPAM_LABEL = "荒らし・レイドスパム";
/**
 * Raid/spam is an optional verdict field (not a CONTENT_CATEGORIES member) so
 * verdicts cached or produced before it existed stay valid. It is judged with
 * the same 0-1 confidence scale and the text/image thresholds.
 */
export function spamMatches(
  verdict: ContentVerdict,
  image: boolean,
  overrides: Record<string, any> = {},
): boolean {
  const options = { ...CONTENT_DEFAULT_CONFIG, ...overrides };
  if (options.spam !== 1 || typeof verdict.spam !== "number")
    return false;
  const threshold = boundedNumber(
    image ? options.imageThreshold : options.textThreshold,
    image ? 0.7 : 0.8,
    0.1,
    1,
  );
  return verdict.spam >= threshold;
}
export const CONTENT_LABELS: Record<ContentCategory, string> = {
  suggestive: "軽度の性的表現・H系",
  explicit: "強度の性的表現・R18",
  harassment: "暴言・嫌がらせ",
  hate: "差別・憎悪",
  threat: "脅迫",
  violence: "残虐・暴力表現",
};
export const CONTENT_DEFAULT_CONFIG = {
  similarCache: 1,
  similarityThreshold: 0.9,
  cacheTtlMinutes: 129600,
  action: "spoiler",
  awardScore: 0,
  maxAiScore: 10,
  fallbackScore: 20,
  imageThreshold: 0.7,
  textThreshold: 0.8,
  imageSuggestiveThreshold: 0.65,
  textSuggestiveThreshold: 0.7,
  suggestive: 1,
  explicit: 1,
  harassment: 1,
  hate: 1,
  threat: 1,
  violence: 1,
  spam: 1,
  scanImages: 1,
  scanText: 1,
  scanUrls: 1,
  maxSampleFrames: 6,
  maxFileSizeMb: 8,
  maxImages: 4,
  timeoutMs: 600000,
  customRulesChannelId: "",
  customRulesMessageId: "1381971374947438703",
};
export const CONTENT_SAFETY_MODEL = config.pexAi.contentSafetyModel || 'lfm3';
export function boundedNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(min, Math.min(max, value))
    : fallback;
}
export function matchingContentCategories(
  verdict: ContentVerdict,
  image: boolean,
  overrides: Record<string, any> = {},
): ContentCategory[] {
  const options = { ...CONTENT_DEFAULT_CONFIG, ...overrides };
  const threshold = boundedNumber(
    image ? options.imageThreshold : options.textThreshold,
    image ? 0.7 : 0.8,
    0.1,
    1,
  );
  return CONTENT_CATEGORIES.filter((category) => {
    const categoryThreshold =
      category === "suggestive"
        ? boundedNumber(
            image
              ? options.imageSuggestiveThreshold
              : options.textSuggestiveThreshold,
            image ? 0.65 : 0.7,
            0.1,
            1,
          )
        : threshold;
    return options[category] === 1 && verdict[category] >= categoryThreshold;
  });
}
export function parseContentVerdict(content: string): ContentVerdict {
  const result = JSON.parse(
    content
      .trim()
      .replace(/^```(?:json)?\s*/, "")
      .replace(/\s*```$/, ""),
  );
  const parsed = result.scores || result;
  if (
    Object.keys(parsed).filter(
      (key) =>
        !["spam", "explanation", "suggestedPoints", "pointsReason", "customRuleViolations"].includes(key),
    ).length !== CONTENT_CATEGORIES.length
  )
    throw new Error("Invalid moderation verdict");
  for (const key of CONTENT_CATEGORIES) {
    if (
      typeof parsed[key] !== "number" ||
      !Number.isFinite(parsed[key]) ||
      parsed[key] < 0 ||
      parsed[key] > 1
    ) {
      throw new Error("Invalid moderation verdict");
    }
  }
  const explanation = parsed.explanation ?? result.explanation;
  if (explanation !== undefined && typeof explanation !== "string")
    throw new Error("Invalid moderation explanation");
  const spam = parsed.spam ?? result.spam;
  if (
    spam !== undefined &&
    (typeof spam !== "number" || !Number.isFinite(spam) || spam < 0 || spam > 1)
  )
    throw new Error("Invalid moderation verdict");
  // Points are advisory: a malformed proposal is discarded (never awarded
  // as-is) and the detector applies its configured fallback instead of
  // failing the whole verdict.
  const rawPoints = parsed.suggestedPoints ?? result.suggestedPoints;
  const suggestedPoints =
    rawPoints !== undefined &&
    Number.isInteger(rawPoints) &&
    rawPoints >= 0 &&
    rawPoints <= 100
      ? rawPoints
      : undefined;
  const rawPointsReason = parsed.pointsReason ?? result.pointsReason;
  const pointsReason =
    typeof rawPointsReason === "string" && rawPointsReason.trim()
      ? rawPointsReason
      : undefined;
  const customRuleViolations = parsed.customRuleViolations ?? result.customRuleViolations;
  if (customRuleViolations !== undefined && (!Array.isArray(customRuleViolations) ||
      customRuleViolations.some((item: unknown) => typeof item !== "string" || !item.trim())))
    throw new Error("Invalid moderation verdict");
  return {
    ...Object.fromEntries(CONTENT_CATEGORIES.map((key) => [key, parsed[key]])),
    ...(spam !== undefined ? { spam } : {}),
    ...(suggestedPoints !== undefined ? { suggestedPoints } : {}),
    ...(pointsReason
      ? { pointsReason: normalizeContentExplanation(pointsReason) }
      : {}),
    ...(explanation
      ? { explanation: normalizeContentExplanation(explanation) }
      : {}),
    ...(customRuleViolations ? { customRuleViolations: customRuleViolations.map((item: string) => normalizeContentExplanation(item)).slice(0, 20) } : {}),
  } as ContentVerdict;
}

export function normalizeModerationText(text: string): string {
  // Keep visible separators for contextual interpretation, but remove invisible
  // format characters and normalize full-width forms used to evade matching.
  return text.normalize("NFKC").replace(/[\u200B-\u200D\u2060\uFEFF]/g, "");
}

/** Discord user mentions alone are addressing someone, not offensive content. */
export function isOnlyDiscordUserMentions(text: string): boolean {
  const normalized = normalizeModerationText(text).trim();
  return /^(?:<@!?\d{15,22}>\s*)+$/u.test(normalized);
}

/** Allow servers to explicitly prohibit user mentions; do not silently bypass such rules. */
export function customRulesBanUserMentions(rules: string): boolean {
  // Only direct mention bans count. Rules against harassment via mentions
  // do not prohibit a harmless ping.
  return /(?:無断|不要|無意味|過度な|連続)\s*(?:の|な)?\s*(?:メンション|mention|ping)|(?:メンション|mention|ping(?:ing)?)(?:を|は|の|すること|行為|自体|そのもの|\s){0,5}(?:原則)?(?:禁止|不可|NG)|(?:禁止|不可|NG)(?:\s|することは)*(?:メンション|mention|ping(?:ing)?)/iu.test(rules);
}

/** Do not let an LLM turn a short, untargeted complaint about being pinged into abuse. */
export function isHarmlessMentionComplaint(text: string): boolean {
  const plain = normalizeModerationText(text).replace(/<@!?\d{15,22}>/g, "").trim();
  return plain.length > 0 && plain.length <= 70 &&
    /(?:メンション|ping|通知)/iu.test(plain) &&
    /(?:され|来|多すぎ|多い|しつこ|うざ|迷惑|困る|飛んで|鳴り)/u.test(plain) &&
    !/(?:お前|あいつ|無能|クズ|死ね|殺す|殴る|差別|肉体関係|セックス|性的|裸|暴力|https?:\/\/)/iu.test(plain);
}

export const CONTENT_SAFETY_PROMPT = 'lfm3-moderation-v3: judge only the current post using same-channel context.';
export const CONTENT_SAFETY_POLICY_REFERENCE = CONTENT_SAFETY_PROMPT;

export interface AiRequestMetrics {
  model: string;
  frames: number;
  retry: boolean;
  elapsedMs?: number;
  status?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  tokensPerSecond?: number;
  batchSize?: number;
  batchIndex?: number;
}

export async function classifyContent(
  text: string, frames: string[] = [], timeoutMs = 300000, formatRetry = false,
  scoring?: ContentScoringPolicy, _model = CONTENT_SAFETY_MODEL,
  requests: AiRequestMetrics[] = [], customRules = "", conversationContext = "", guildId?: string,
): Promise<ContentVerdict> {
  const uniqueFrames = [...new Set(frames)];
  // LFM3 on HomePC handles every moderation request, text and media alike.
  return classifyWithLfm(text, uniqueFrames, timeoutMs, formatRetry, scoring, requests, customRules, 0, conversationContext, guildId);
}

export class ContentSafetyDetector implements Detector {
  name = "contentSafety";
  constructor(
    private readonly readImage: typeof resolveContentMedia = resolveContentMedia,
    private readonly cache = new ContentVerdictCache(),
  ) {}
  private active = 0;
  private waiting: Array<() => void> = [];
  private inFlight = new Map<string, Promise<ContentVerdict>>();
  clearCache(guildId: string) {
    return this.cache.clear(guildId);
  }

  async detect(
    message: Message,
    context: DetectionContext,
  ): Promise<DetectionResult> {
    const settings = context.settings.detectors[this.name];
    if (!settings?.enabled || context.isMessageDeleted?.())
      return { scoreDelta: 0, reasons: [] };
    // Admit six posts for batching; the classifier limits model HTTP concurrency to two.
    if (this.active >= 6) {
      if (this.waiting.length >= 32)
        throw new Error("Moderation queue full; message not scanned");
      await new Promise<void>((resolve, reject) => {
        const resume = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          this.waiting = this.waiting.filter((entry) => entry !== resume);
          reject(new Error("Moderation queue timeout; message not scanned"));
        }, 600000);
        this.waiting.push(resume);
      });
    } else this.active++;
    try {
      return await this.scan(
        message,
        settings.config || {},
        context.guildId || "default",
        context.isMessageDeleted,
      );
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }

  private async scan(
    message: Message,
    overrides: Record<string, any>,
    guildId: string,
    isMessageDeleted?: () => boolean,
  ): Promise<DetectionResult> {
    const scanStarted = Date.now();
    let auditMetadata: Record<string, any> = {};
    const stopped = (): DetectionResult => ({ scoreDelta: 0, reasons: [], metadata: {
      ...auditMetadata, model: CONTENT_SAFETY_MODEL, elapsedMs: Date.now() - scanStarted, stoppedBecauseDeleted: true,
    } });
    if (isMessageDeleted?.()) return stopped();
    const options = { ...CONTENT_DEFAULT_CONFIG, ...overrides };
    if (!CONTENT_CATEGORIES.some((category) => options[category] === 1))
      return { scoreDelta: 0, reasons: [] };
    const fallbackPoints = Math.floor(
      boundedNumber(options.fallbackScore, 20, 0, 100),
    );
    const scoring: ContentScoringPolicy | undefined =
      options.awardScore === 1
        ? {
            maxPoints: Math.floor(
              boundedNumber(options.maxAiScore, 10, 1, 100),
            ),
            categories: CONTENT_CATEGORIES.filter(
              (category) => options[category] === 1,
            ),
            fallbackPoints,
          }
        : undefined;
    const content = message.content;
    // Forwarded bodies live on messageSnapshots, not content; the scored
    // post is the effective text. `expected` below keeps the raw content
    // because deletion verification compares against the live message.
    const effectiveContent = getEffectiveContent(message);
    let replyContext = "";
    if (options.scanText === 1 && message.reference?.messageId) {
      try {
        const referenced = await message.fetchReference();
        if (isMessageDeleted?.()) return stopped();
        const referencedText = referenced.content?.trim();
        if (referencedText && (!referenced.channelId || referenced.channelId === message.channelId))
          replyContext = referencedText.slice(0, 1000);
      } catch {
        // A deleted or inaccessible reply target must not make moderation fail.
      }
    }
    // Surrounding conversation is context data and must not be scored as this post.
    const contextualContent = effectiveContent;
    let conversationContext = options.scanText === 1
      ? await loadContentConversationContext(message, replyContext)
      : "";
    let customRules = "";
    if (/^[1-9]\d{0,19}$/.test(String(options.customRulesChannelId || "")) &&
        /^[1-9]\d{0,19}$/.test(String(options.customRulesMessageId || ""))) {
      try {
        const channel = await message.guild?.channels.fetch(String(options.customRulesChannelId));
        if (channel?.isTextBased() && "messages" in channel) {
          const ruleMessage = await channel.messages.fetch(String(options.customRulesMessageId));
          customRules = ruleMessage.content.trim().slice(0, 6000);
        }
      } catch (error) {
        Logger.warn(`[ContentSafety] custom rules unavailable guild=${guildId}: ${contentFailureReason(error)}`);
      }
    }
    const started = Date.now();
    const trace = (event: string) =>
      Logger.info(
        `[ContentSafety] guild=${guildId} message=${message.id} ${event}`,
      );
    trace("scan-start");
    const expected = {
      content,
      editedTimestamp: message.editedTimestamp,
      attachmentIds: [...message.attachments.keys()].join(),
    };
    const hits = new Set<ContentCategory>();
    let spamHit = false;
    const customRuleHits = new Set<string>();
    const analyses: Array<{
      source: string;
      scores: ContentVerdict;
      cache: string;
      similarity: number;
      frames: number;
      elapsedMs: number;
      requests: AiRequestMetrics[];
      matchedCategories: ContentCategory[];
      spamMatched: boolean;
    }> = [];
    const files: Array<{ data: Buffer; name: string; sourceUrl: string }> = [];
    const errors: string[] = [];
    const allRequests: AiRequestMetrics[] = [];
    auditMetadata = { analyses, errors, requests: allRequests };
    let stage = "cache";
    const check = async (text: string, frames: string[], source: string): Promise<boolean> => {
      if (isMessageDeleted?.()) return false;
      const analysisStarted = Date.now();
      const requests: AiRequestMetrics[] = [];
      let shared = false;
      stage = "cache";
      text = normalizeModerationText(text);
      frames = [...new Set(frames)];
      trace(`analysis-start source=${source} frames=${frames.length}`);
      const classifierModel = LFM3_MODEL;
      const policy = buildLfmInstructions(customRules);
      const policyScope = createHash("sha256").update(JSON.stringify([classifierModel, CONTENT_SAFETY_PROMPT, policy, scoring])).digest("hex");
      const key = createHash("sha256")
        .update(
          JSON.stringify([
            classifierModel,
            "moderation-routing-v3",
            CONTENT_SAFETY_PROMPT,
            policyScope,
            scoring,
            customRules,
            conversationContext,
            text,
            frames,
          ]),
        )
        .digest("hex");
      const input = await similarityInput(text, frames);
      // Different nearby conversations must never reuse a positive cached verdict.
      const contextHash = createHash("sha256").update(conversationContext).digest("hex");
      input.guard = "moderation-v3:" + policyScope + ":" + contextHash + ":" + input.guard;
      const revision = this.cache.revision(guildId);
      // Distinct Discord posts must reach the batch independently, including repeated spam.
      const requestKey = `${guildId}:${message.channelId}:${message.id}:${revision}:${key}`;
      const cached = this.cache.get(
        guildId,
        key,
        input,
        options.similarCache === 1 &&
          options.action !== "delete" &&
          options.awardScore !== 1
          ? boundedNumber(options.similarityThreshold, 0.9, 0.9, 1)
          : 2,
        (value) =>
          matchingContentCategories(value, frames.length > 0, options).length > 0 ||
          spamMatches(value, frames.length > 0, options) ||
          Boolean(value.customRuleViolations?.length),
      );
      let verdict: ContentVerdict;
      if (cached) verdict = cached.verdict;
      else {
        stage = "ai";
        let pending = this.inFlight.get(requestKey);
        shared = !!pending;
        if (!pending) {
          const aiDeadline = Date.now() + boundedNumber(options.timeoutMs, 600000, 5000, 600000);
          const requestVerdict = (retry: boolean) => withContentBatchScope(
            { channelId: message.channelId, createdTimestamp: message.createdTimestamp ?? Date.now() },
            () => classifyContent(
              text, frames, Math.max(1, aiDeadline - Date.now()), retry, scoring,
              CONTENT_SAFETY_MODEL, requests, customRules, conversationContext, guildId,
            ),
          );
          pending = requestVerdict(false).catch((error) => {
            const reason = contentFailureReason(error);
            const retryable = ["Invalid JSON response", "Truncated moderation response",
              "Invalid moderation verdict", "Invalid moderation explanation", "Invalid moderation points"].includes(reason);
            if (!retryable || aiDeadline - Date.now() < 5000) throw error;
            trace(`analysis-retry source=${source} reason=${reason}`);
            return requestVerdict(true);
          })
            .then((result) => {
              this.cache.set(
                guildId,
                key,
                input,
                result,
                boundedNumber(options.cacheTtlMinutes, 129600, 1, 129600) * 60 * 1000,
                revision,
              );
              return result;
            })
            .finally(() => {
              allRequests.push(...requests);
              this.inFlight.delete(requestKey);
            });
          this.inFlight.set(requestKey, pending);
        }
        verdict = await pending;
      }
      if (isMessageDeleted?.()) return false;
      // LFM3 sometimes fabricates harassment or suggestive content from neutral
      // complaints about receiving pings. Only override a short, untargeted,
      // text-only complaint; any image or substantive harmful language is scanned.
      if (!frames.length && isHarmlessMentionComplaint(text)) {
        for (const category of CONTENT_CATEGORIES) verdict[category] = 0;
        verdict.spam = 0;
        verdict.customRuleViolations = [];
        verdict.explanation = "メンションに関する状況説明で、違反表現はありません。";
      }
      analyses.push({
        source,
        scores: verdict,
        cache: cached?.cache || (shared ? "shared" : "miss"),
        frames: frames.length,
        elapsedMs: Date.now() - analysisStarted,
        requests,
        matchedCategories: matchingContentCategories(verdict, frames.length > 0, options),
        spamMatched: spamMatches(verdict, frames.length > 0, options),
        similarity: cached?.similarity || 0,
      });
      trace(
        `analysis-ok source=${source} cache=${cached?.cache || "miss"} scores=${JSON.stringify(Object.fromEntries(CONTENT_CATEGORIES.map((key) => [key, verdict[key]])))}`,
      );
      trace(
        `analysis-reason source=${source} explanation=${JSON.stringify(verdict.explanation)} suggestedPoints=${verdict.suggestedPoints ?? "off"} pointsReason=${JSON.stringify(verdict.pointsReason ?? "")}`,
      );
      for (const category of matchingContentCategories(
        verdict,
        frames.length > 0,
        options,
      ))
        hits.add(category);
      if (spamMatches(verdict, frames.length > 0, options)) spamHit = true;
      for (const rule of verdict.customRuleViolations || []) customRuleHits.add(rule);
      return true;
    };
    const urlOnly =
      /https?:\/\//i.test(effectiveContent) &&
      !effectiveContent.replace(/https?:\/\/[^\s<>|]+/gi, "").replace(/[\s<>|]/g, "");
    if (
      options.scanText === 1 &&
      effectiveContent.trim() &&
      // A ping-only text is not abuse or a custom-rule breach by itself.
      // Other attachments and embeds are still checked below.
      !(isOnlyDiscordUserMentions(effectiveContent) && !customRulesBanUserMentions(customRules)) &&
      !(urlOnly && options.scanImages === 1 && options.scanUrls === 1)
    ) {
      try {
        if (!(await check(contextualContent, [], "text"))) return stopped();
      } catch (error) {
        errors.push(
          `text-analysis-failed stage=${stage}: ${contentFailureReason(error)}`,
        );
      }
    }
    const urls = new Set<string>();
    if (options.scanImages === 1) {
      for (const attachment of getMediaAttachments(message).filter(
        isVisualAttachment,
      ))
        urls.add(attachment.url);
      // Forwarded snapshots carry their own attachments; scan them too.
      for (const snapshot of getForwardedSnapshots(message)) {
        for (const attachment of getMediaAttachments(snapshot).filter(
          isVisualAttachment,
        ))
          urls.add(attachment.url);
      }
      if (options.scanUrls === 1) {
        for (const url of extractContentUrls(effectiveContent)) urls.add(url);
        for (const snapshot of getForwardedSnapshots(message)) {
          for (const embed of (snapshot.embeds as any[]) || []) {
            if (embed.image?.url) urls.add(embed.image.url);
            if (embed.thumbnail?.url) urls.add(embed.thumbnail.url);
            if (embed.video?.url) urls.add(embed.video.url);
          }
        }
        for (const embed of message.embeds || []) {
          if (embed.image?.url) urls.add(embed.image.url);
          if (embed.thumbnail?.url) urls.add(embed.thumbnail.url);
          if (embed.video?.url) urls.add(embed.video.url);
        }
      }
    }
    const limit = Math.floor(boundedNumber(options.maxImages, 4, 1, 10));
    if (urls.size > limit) errors.push("image-limit-exceeded");
    for (const [index, url] of [...urls].slice(0, limit).entries()) {
      if (isMessageDeleted?.()) return stopped();
      // Scan ALL referenced media before any destructive action. An earlier text
      // match must never cause a later attachment to disappear from a repost.
      let bytes = 0;
      let frameCount = 0;
      stage = "download-or-image-validation";
      trace(
        `media-start source=image-${index + 1} urlHash=${createHash("sha256").update(url).digest("hex").slice(0, 12)}`,
      );
      try {
        const media = await this.readImage(
          url,
          boundedNumber(options.maxFileSizeMb, 8, 1, 10) * 1024 * 1024,
        );
        if (isMessageDeleted?.()) return stopped();
        bytes = media.data.length;
        stage = "frame-extraction";
        const frames = await prepareContentMedia(
          media.data,
          media.type,
          boundedNumber(options.maxSampleFrames, 6, 1, 12),
        );
        if (isMessageDeleted?.()) return stopped();
        frameCount = frames.length;
        if (!frameCount) throw new Error("No decodable media frames");
        trace(
          `frames-ready source=image-${index + 1} bytes=${bytes} frames=${frameCount}`,
        );
        // Include the same post's text so the model can interpret visual context.
        // Respect text opt-out; URL-only posts need no duplicate URL text.
        if (!(await check(
          options.scanText === 1 && !urlOnly ? contextualContent : "",
          frames,
          `image-${index + 1}`,
        ))) return stopped();
        files.push({
          data: media.data,
          name: `image-${files.length + 1}.${media.type}`,
          sourceUrl: url,
        });
      } catch (error) {
        // scanUrls also accepts ordinary web-page URLs. A page without an
        // Open Graph/Twitter preview simply has no image to moderate; it is
        // not a failed image scan. Actual downloads, decodes, and AI failures
        // remain fail-open errors and are reported below.
        if (contentFailureReason(error) === "No preview image") {
          trace(`media-skip source=image-${index + 1} reason=no-preview-image`);
          continue;
        }
        errors.push(
          `image-analysis-failed source=image-${index + 1} stage=${stage} bytes=${bytes} frames=${frameCount}: ${contentFailureReason(error)}`,
        );
      }
    }
    // Inference takes several seconds. Before an irreversible action on
    // text-only content, re-fetch follow-ups posted while the model was thinking.
    // If context changes, discard the old positive result and reassess once.
    if (!errors.length && analyses.length === 1 && analyses[0].source === "text" &&
        (hits.size > 0 || customRuleHits.size > 0 || spamHit) && !isMessageDeleted?.()) {
      const freshContext = await loadContentConversationContext(message, replyContext, 0);
      if (freshContext && freshContext !== conversationContext) {
        trace("context-updated rechecking text before action");
        conversationContext = freshContext;
        analyses.length = 0;
        hits.clear();
        spamHit = false;
        customRuleHits.clear();
        try {
          if (!(await check(contextualContent, [], "text"))) return stopped();
        } catch (error) {
          errors.push("text-recheck-failed stage=" + stage + ": " + contentFailureReason(error));
        }
      }
    }
    trace(
      `scan-end matched=${[...hits].join(",") || "none"} errors=${errors.length} ms=${Date.now() - started}`,
    );
    // Incomplete scans are never permission to delete or replace the original,
    // even if another part of the same message was positively classified.
    if (errors.length) {
      const primaryFailure = errors[0]?.replace(/^.*?: /, "") || "Content safety processing failed";
      throw Object.assign(new Error(
        `ContentSafety incomplete: guild=${guildId} message=${message.id}; ${errors.join("; ")}`,
      ), {
        contentFailureReason: primaryFailure,
        auditMetadata: { model: allRequests.at(-1)?.model || CONTENT_SAFETY_MODEL, analyses, errors, requests: allRequests, elapsedMs: Date.now() - started },
      });
    }
    const explained = analyses
      .filter(
        (item) =>
          item.scores.explanation &&
          (matchingContentCategories(
            item.scores,
            item.source !== "text",
            options,
          ).length > 0 || item.spamMatched || Boolean(item.scores.customRuleViolations?.length)),
      )
      .sort(
        (a, b) => {
          const strength = (item: typeof a) => {
            const categories = matchingContentCategories(
              item.scores, item.source !== "text", options,
            );
            return Math.max(item.scores.customRuleViolations?.length ? 1 : 0,
              ...(item.spamMatched ? [item.scores.spam ?? 0] : []),
              ...categories.map((key) => item.scores[key]));
          };
          return strength(b) - strength(a);
        },
      )[0];
    let aiExplanation = hits.size || customRuleHits.size || spamHit
      ? explained
        ? `${explained.cache === "similar" ? "類似投稿の判定理由：" : ""}${explained.scores.explanation}`
        : "AIから短い説明が返されませんでした。"
      : undefined;
    // Points come from the model itself. An analysis whose verdict carries no
    // usable proposal falls back to the configured fixed points, so a hit is
    // still scored when the model forgets or garbles the points field.
    let scored: (typeof analyses)[number] | undefined;
    let scoreDelta = 0;
    let pointsSource: "ai" | "fallback" | undefined;
    if (scoring) {
      const effectivePoints = (item: (typeof analyses)[number]) =>
        item.scores.suggestedPoints ?? scoring.fallbackPoints ?? fallbackPoints;
      scored = analyses
        .filter(
          (item) =>
            matchingContentCategories(
              item.scores,
              item.source !== "text",
              options,
            ).length || item.spamMatched,
        )
        .sort((a, b) => effectivePoints(b) - effectivePoints(a))[0];
      if (scored) {
        scoreDelta = Math.min(
          scoring.maxPoints,
          Math.max(0, effectivePoints(scored)),
        );
        pointsSource =
          scored.scores.suggestedPoints !== undefined ? "ai" : "fallback";
      }
    }
    const appliedPointsReason = scored
      ? scored.scores.pointsReason ??
        (pointsSource === "fallback"
          ? "AIが点数を提示しなかったため固定値を適用しました。"
          : "AIの重大度提案に基づきます。")
      : undefined;
    if (aiExplanation && scored)
      aiExplanation += ` 加算${scoreDelta}点：${appliedPointsReason}`;
    trace(
      `scan-score appliedPoints=${scoreDelta} pointsSource=${pointsSource ?? "none"} pointsReason=${JSON.stringify(appliedPointsReason ?? (scoring ? "検知閾値に達した対象カテゴリなし" : "スコア加算OFF"))}`,
    );
    return {
      ...(aiExplanation ? { aiExplanation } : {}),
      scoreDelta,
      reasons: [...hits].map((category) => CONTENT_LABELS[category]).concat(spamHit ? [SPAM_LABEL] : []).concat([...customRuleHits].map(rule => `独自ルール: ${rule}`)),
      ...(hits.size || customRuleHits.size || spamHit
        ? options.action === "delete" || spamHit
          ? { contentDeletion: expected }
          : {
              spoilerRepost: {
                files,
                categories: [...hits].map(
                  (category) => CONTENT_LABELS[category],
                ).concat([...customRuleHits].map(rule => `独自ルール: ${rule}`)),
                expected,
                aiExplanation,
              },
            }
        : {}),
      metadata: {
        model: allRequests.at(-1)?.model || CONTENT_SAFETY_MODEL,
        elapsedMs: Date.now() - started,
        thresholds: { image: options.imageThreshold, text: options.textThreshold, imageSuggestive: options.imageSuggestiveThreshold, textSuggestive: options.textSuggestiveThreshold },
        enabledCategories: CONTENT_CATEGORIES.filter(category => options[category] === 1),
        action: options.action === "delete" ? "delete" : "spoiler",
        aiExplanation,
        analyses,
        requests: allRequests,
        errors,
        scoring,
        appliedPoints: scoreDelta,
        pointsReason: appliedPointsReason,
        pointsSource: pointsSource ?? null,
        spamMatched: spamHit,
        stoppedAfterMatch: hits.size > 0 || spamHit,
        customRulesEnabled: Boolean(customRules),
        customRuleViolations: [...customRuleHits],
      },
    };
  }
}
