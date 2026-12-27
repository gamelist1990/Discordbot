import { execSync } from "node:child_process";
import { database } from "../src/core/persistence/Database.js";
import type { AIConversationEntry } from "../src/core/ai/AIConversationHistory.js";
import {
  clearStaffMemory,
  conversationReviewGroups,
  staffMemoryList,
  updateStaffMemoriesForDay,
  type StaffMemoryHistoryMessage,
} from "../src/core/ai/StaffAIMemory.js";

const GUILD_ID = "890315487962095637";
const SINCE_DAY = "2026-12-22";
const SINCE_MS = new Date("2026-12-22T00:00:00+09:00").getTime();

const history = (await database.get<StaffMemoryHistoryMessage[]>(GUILD_ID, `Guild/${GUILD_ID}/conversation-memory-history`, [])) || [];
const staff = (await database.get<AIConversationEntry[]>(GUILD_ID, `Guild/${GUILD_ID}/dataset`, [])) || [];
const existing = await staffMemoryList(GUILD_ID);
const editedIds = new Set(existing.filter(m => m.editedByStaff).map(m => m.id));

const groups = conversationReviewGroups([...history, ...staff], SINCE_MS, Date.now())
  .filter(g => g.day >= SINCE_DAY && !editedIds.has(`daily:channel:${g.channelId}:${g.day}`))
  .sort((a, b) => b.day.localeCompare(a.day) || (b.channelId === "1482537395986501734" ? 1 : 0) - (a.channelId === "1482537395986501734" ? 1 : 0));

console.log(`[regen] Start: ${new Date().toISOString()} | targets=${groups.length} (since ${SINCE_DAY})`);
for (const g of groups) {
  console.log(`  - ${g.day} #${g.channelName || g.channelId} (${g.channelId})`);
}

for (const [idx, g] of groups.entries()) {
  const id = `daily:channel:${g.channelId}:${g.day}`;
  const label = `${idx + 1}/${groups.length} ${g.day} #${g.channelName || g.channelId}`;
  console.log(`[regen] >>> BEGIN ${label}`);
  const t0 = Date.now();
  try {
    await clearStaffMemory(GUILD_ID, id);
    const ac = new AbortController();
    await updateStaffMemoriesForDay(GUILD_ID, g.day, true, ac.signal, g.channelId, g.channelName);
    const updated = (await staffMemoryList(GUILD_ID)).find(m => m.id === id);
    const sec = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`[regen] <<< OK ${label} in ${sec}s | ev=${updated?.evidenceCount ?? 0} | len=${updated?.content?.length ?? 0}`);
    if (idx === 0 || idx === groups.length - 1) {
      execSync("sudo systemctl restart bot.service", { stdio: "inherit" });
      console.log(`[regen] bot.service restarted after ${label}`);
    }
  } catch (err) {
    const sec = ((Date.now() - t0) / 1000).toFixed(1);
    console.error(`[regen] !!! FAIL ${label} after ${sec}s:`, err);
  }
}
console.log(`[regen] ALL DONE: ${new Date().toISOString()}`);
process.exit(0);
