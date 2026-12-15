// Called by .github/workflows/wsj-to-words.yml.
// Input: client_payload.text of the repository_dispatch event (read from the event file,
// not an env var, because Actions logs show step env values and this repo is public).
// With client_payload.word, looks up the typed words/idioms (comma or newline separated) instead.
// With no text, the latest screenshot uploaded to the ntfy topic "<NTFY_TOPIC>-inbox"
// in the last 10 minutes is used instead.
// - Sends the Korean translation to the phone via ntfy (never written to the repo or logs).
// - Appends new words/idioms/phrases to data/words.json.
// - Writes the added terms to $GITHUB_OUTPUT as `terms`.
import fs from "node:fs";
import Anthropic from "@anthropic-ai/sdk";

const WORDS = "data/words.json";
const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
const text = (event.client_payload?.text || "").trim();
const word = (event.client_payload?.word || "").trim();

// ntfy.sh rate-limits by IP, and GitHub runners share IPs: retry on 429 and server errors.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function ntfyFetch(url, init) {
  let res;
  for (const wait of [3000, 6000, 12000, 24000, 0]) {
    res = await fetch(url, init);
    if (res.status !== 429 && res.status < 500) return res;
    if (wait) await sleep(wait);
  }
  return res;
}

async function notify(title, message) {
  // ntfy messages are limited to 4096 bytes; split long ones.
  const chunks = [];
  let cur = "";
  for (const line of message.split("\n")) {
    if (Buffer.byteLength(cur + line + "\n") > 3800 && cur) { chunks.push(cur); cur = ""; }
    cur += line + "\n";
  }
  if (cur.trim()) chunks.push(cur);
  for (const [i, chunk] of chunks.entries()) {
    const res = await ntfyFetch("https://ntfy.sh/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        topic: process.env.NTFY_TOPIC,
        title: chunks.length > 1 ? `${title} (${i + 1}/${chunks.length})` : title,
        message: chunk.trim(),
        priority: 4, // high: shows as a heads-up popup over the current screen
      }),
    });
    if (!res.ok) throw new Error(`ntfy failed: ${res.status}`);
  }
}

if (/^https?:\/\/\S+$/.test(text)) {
  await notify("WSJ 해석 실패", "본문이 없어요. 링크가 아니라 기사 문단을 선택해서 공유해 주세요.");
  process.exit(0);
}

// Screenshot mode: find the newest image attachment in the inbox topic.
let image = null;
if (!text && !word) {
  // The signal can arrive before the upload finishes: poll a few times.
  let msgs = [];
  let latest;
  for (let i = 0; i < 3 && !latest; i++) {
    if (i) await sleep(10000);
    const res = await ntfyFetch(`https://ntfy.sh/${process.env.NTFY_TOPIC}-inbox/json?poll=1&since=10m`);
    if (!res.ok) throw new Error(`ntfy inbox failed: ${res.status}`);
    msgs = (await res.text()).split("\n").filter(Boolean).map((l) => JSON.parse(l))
      .filter((m) => m.event === "message");
    latest = msgs.filter((m) => m.attachment?.type?.startsWith("image/")
      && m.attachment.url.startsWith("https://ntfy.sh/file/")).at(-1);
  }
  if (!latest) {
    await notify("WSJ 해석 실패", "최근 10분 안에 올라온 스크린샷이 없어요.");
    process.exit(0);
  }
  // The phone can fire twice for one screenshot; skip an image an earlier run already took.
  if (msgs.some((m) => m.message === `done:${latest.id}`)) process.exit(0);
  const done = await ntfyFetch(`https://ntfy.sh/${process.env.NTFY_TOPIC}-inbox`, { method: "POST", body: `done:${latest.id}` });
  if (!done.ok) throw new Error(`ntfy inbox mark failed: ${done.status}`);
  const att = latest.attachment;
  const img = await ntfyFetch(att.url);
  if (!img.ok) throw new Error(`screenshot download failed: ${img.status}`);
  const data = Buffer.from(await img.arrayBuffer()).toString("base64");
  if (data.length > 5 * 1024 * 1024) {
    await notify("WSJ 해석 실패", "스크린샷이 너무 커요 (5MB 초과).");
    process.exit(0);
  }
  image = { type: "image", source: { type: "base64", media_type: att.type, data } };
}

const words = JSON.parse(fs.readFileSync(WORDS, "utf8"));
const existing = new Set(words.map((w) => w.term.toLowerCase()));

const entrySchema = {
  type: "object",
  additionalProperties: false,
  required: ["type", "term", "meaning", "note", "examples"],
  properties: {
    type: { type: "string", enum: ["word", "idiom", "phrase"] },
    term: { type: "string" },
    meaning: { type: "string" },
    note: { type: "string" },
    examples: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["en", "ko"],
        properties: { en: { type: "string" }, ko: { type: "string" } },
      },
    },
  },
};

const ENTRY_RULES = `   - type: "word", "idiom" (idioms and phrasal verbs), or "phrase" (useful collocations/sentence patterns that are not idioms).
   - term: base/dictionary form (e.g. "rein in", not "reined in").
   - meaning: Korean meaning; for words start with the part of speech, e.g. "(형)", "(동)", "(명)".
   - note: short Korean note on nuance, usage, or a similar expression.
   - examples: exactly 3 natural, everyday English sentences (not copied from the article), each with a Korean translation.`;

const added = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" }); // YYYY-MM-DD
const toEntry = (e) => ({
  type: e.type,
  term: e.term.trim(),
  meaning: e.meaning,
  ...(e.note ? { note: e.note } : {}),
  examples: e.examples,
  added,
});
const saveAndOutput = (newEntries) => {
  if (newEntries.length) {
    fs.writeFileSync(WORDS, JSON.stringify([...words, ...newEntries], null, 2) + "\n");
  }
  const terms = newEntries.map((e) => e.term).join(", ");
  fs.appendFileSync(process.env.GITHUB_OUTPUT || "/dev/null", `terms=${terms}\n`);
};
const client = new Anthropic();

// Word mode: the user typed words/idioms to look up.
if (word) {
  const asked = [...new Set(word.split(/[,\n]/).map((t) => t.trim()).filter(Boolean))];
  const find = (t) => words.find((w) => w.term.toLowerCase() === t.trim().toLowerCase());
  const saved = asked.map(find).filter(Boolean);
  const toAsk = asked.filter((t) => !find(t));
  const newEntries = [];
  if (toAsk.length) {
    const r = await client.beta.messages.create({
      model: "claude-sonnet-5-5",
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: {
        effort: "low",
        format: {
          type: "json_schema",
          schema: {
            type: "object",
            additionalProperties: false,
            required: ["entries"],
            properties: { entries: { type: "array", items: entrySchema } },
          },
        },
      },
      system: `You help a Korean learner study English. For each English word or idiom the user sends (one per line; fix obvious typos), return one item in "entries":\n${ENTRY_RULES}`,
      messages: [{ role: "user", content: toAsk.join("\n") }],
    });
    if (r.stop_reason !== "end_turn") {
      await notify("단어 검색 실패", `Claude 응답이 끝나지 않았어요 (stop_reason: ${r.stop_reason}).`);
      process.exit(1);
    }
    for (const e of JSON.parse(r.content.find((b) => b.type === "text").text).entries) {
      const old = find(e.term);
      if (old) { if (!saved.includes(old)) saved.push(old); continue; }
      if (!e.term.trim() || e.examples.length !== 3 || newEntries.some((n) => n.term.toLowerCase() === e.term.trim().toLowerCase())) continue;
      newEntries.push(toEntry(e));
    }
  }
  saveAndOutput(newEntries);
  const fmt = (e, tag) => `• ${e.term}${tag} — ${e.meaning}${e.note ? `\n  ${e.note}` : ""}\n`
    + e.examples.map((x) => `  - ${x.en}\n    ${x.ko}`).join("\n");
  await notify("단어 검색", [...newEntries.map((e) => fmt(e, "")), ...saved.map((e) => fmt(e, " (이미 저장됨)"))].join("\n\n") || "결과가 없어요.");
  process.exit(0);
}

const schema = {
  type: "object",
  additionalProperties: false,
  required: ["paragraphs"],
  properties: {
    paragraphs: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["translation", "entries"],
        properties: {
          translation: { type: "string" },
          entries: { type: "array", items: entrySchema },
        },
      },
    },
  },
};

const system = `You help a Korean learner read Wall Street Journal articles.
Given a passage (as text, or as a screenshot of the WSJ app: read only the article text and ignore menus, ads, and other UI), return "paragraphs": one item per paragraph of the passage, in order. For each paragraph:
1. "translation": a natural Korean translation of that paragraph, sentence by sentence (each English sentence on its own line followed by its Korean translation on the next line, blank line between pairs).
2. "entries": every idiom, phrasal verb, or useful expression used in that paragraph that fits this level, chosen for a learner between beginner and intermediate level (about CEFR A2-B1): common, reusable expressions they probably don't know yet. Prefer idioms/phrasal verbs/collocations over single words. Skip trivial words (e.g. "go", "big"), rare or advanced vocabulary, jargon, proper nouns, and anything already listed for an earlier paragraph. Include expressions even if they are in the already-saved list; if an expression is in that list (even in a different form, e.g. \"refer to as\" vs \"refer to A as B\"), use the saved term exactly as written there. Can be empty.
${ENTRY_RULES}
   - In "note", also mention how it is used in this passage.`;

const savedList = `Already saved: ${words.map((w) => w.term).join(" | ")}`;
const response = await client.beta.messages.create({
  model: "claude-sonnet-5-5",
  max_tokens: 16000,
  betas: ["server-side-fallback-2026-07-01"],
  fallbacks: "default",
  output_config: { effort: "low", format: { type: "json_schema", schema } },
  system,
  messages: [{
    role: "user",
    content: image
      ? [image, { type: "text", text: `${savedList}\n\nThe passage is the article text in this screenshot.` }]
      : `${savedList}\n\n<passage>\n${text}\n</passage>`,
  }],
});

if (response.stop_reason !== "end_turn") {
  await notify("WSJ 해석 실패", `Claude 응답이 끝나지 않았어요 (stop_reason: ${response.stop_reason}).`);
  process.exit(1);
}
const result = JSON.parse(response.content.find((b) => b.type === "text").text);

const newEntries = [];
const sections = [];
for (const p of result.paragraphs) {
  const shown = [];
  for (const e of p.entries) {
    const key = e.term.trim().toLowerCase();
    if (!key) continue;
    // Show every expression; save only new, well-formed ones.
    const isNew = !existing.has(key) && e.examples.length === 3;
    if (isNew) {
      existing.add(key);
      newEntries.push(toEntry(e));
    }
    shown.push({ ...e, tag: isNew ? "" : " (저장됨)" });
  }
  const list = shown.map((e) => `• ${e.term.trim()}${e.tag} — ${e.meaning}${e.note ? `\n  ${e.note}` : ""}`).join("\n");
  sections.push(p.translation.trim() + (list ? `\n\n📌 표현\n${list}` : ""));
}

saveAndOutput(newEntries);

await notify("WSJ 해석", sections.join("\n\n━━━━━━━━\n\n"));
