// Called by .github/workflows/wsj-to-words.yml.
// Input: client_payload.text of the repository_dispatch event (read from the event file,
// not an env var, because Actions logs show step env values and this repo is public).
// - Sends the Korean translation to the phone via ntfy (never written to the repo or logs).
// - Appends new words/idioms/phrases to data/words.json.
// - Writes the added terms to $GITHUB_OUTPUT as `terms`.
import fs from "node:fs";
import Anthropic from "@anthropic-ai/sdk";

const WORDS = "data/words.json";
const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
const text = (event.client_payload?.text || "").trim();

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
    const res = await fetch("https://ntfy.sh/", {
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

if (!text || /^https?:\/\/\S+$/.test(text)) {
  await notify("WSJ 해석 실패", "본문이 없어요. 링크가 아니라 기사 문단을 선택해서 공유해 주세요.");
  process.exit(0);
}

const words = JSON.parse(fs.readFileSync(WORDS, "utf8"));
const existing = new Set(words.map((w) => w.term.toLowerCase()));

const schema = {
  type: "object",
  additionalProperties: false,
  required: ["translation", "entries"],
  properties: {
    translation: { type: "string" },
    entries: {
      type: "array",
      items: {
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
      },
    },
  },
};

const system = `You help a Korean learner read Wall Street Journal articles.
Given a passage, return:
1. "translation": a natural Korean translation of the passage, sentence by sentence (each English sentence on its own line followed by its Korean translation on the next line, blank line between pairs).
2. "entries": up to 8 words, idioms/phrasal verbs, or useful phrases from the passage worth studying for an intermediate learner. Skip very basic words and anything in the already-saved list.
   - type: "word", "idiom" (idioms and phrasal verbs), or "phrase" (useful collocations/sentence patterns that are not idioms).
   - term: base/dictionary form (e.g. "rein in", not "reined in").
   - meaning: Korean meaning; for words start with the part of speech, e.g. "(형)", "(동)", "(명)".
   - note: short Korean note on nuance, usage, or a similar expression; mention how it is used in this passage.
   - examples: exactly 3 natural, everyday English sentences (not copied from the article), each with a Korean translation.`;

const client = new Anthropic();
const response = await client.beta.messages.create({
  model: "claude-sonnet-5-5",
  max_tokens: 16000,
  betas: ["server-side-fallback-2026-07-01"],
  fallbacks: "default",
  output_config: { effort: "low", format: { type: "json_schema", schema } },
  system,
  messages: [{
    role: "user",
    content: `Already saved (skip these): ${[...existing].join(", ")}\n\n<passage>\n${text}\n</passage>`,
  }],
});

if (response.stop_reason !== "end_turn") {
  await notify("WSJ 해석 실패", `Claude 응답이 끝나지 않았어요 (stop_reason: ${response.stop_reason}).`);
  process.exit(1);
}
const result = JSON.parse(response.content.find((b) => b.type === "text").text);

const added = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" }); // YYYY-MM-DD
const newEntries = [];
for (const e of result.entries) {
  const key = e.term.trim().toLowerCase();
  if (!key || existing.has(key) || e.examples.length !== 3) continue;
  existing.add(key);
  const entry = { type: e.type, term: e.term.trim(), meaning: e.meaning };
  if (e.note) entry.note = e.note;
  entry.examples = e.examples;
  entry.added = added;
  newEntries.push(entry);
}

if (newEntries.length) {
  fs.writeFileSync(WORDS, JSON.stringify([...words, ...newEntries], null, 2) + "\n");
}
const terms = newEntries.map((e) => e.term).join(", ");
fs.appendFileSync(process.env.GITHUB_OUTPUT || "/dev/null", `terms=${terms}\n`);

const list = newEntries
  .map((e) => `• ${e.term} — ${e.meaning}${e.note ? `\n  ${e.note}` : ""}`)
  .join("\n");
await notify(
  "WSJ 해석",
  `${result.translation.trim()}\n\n📌 저장한 표현\n${list || "(새 표현 없음)"}`,
);
