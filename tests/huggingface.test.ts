import assert from "node:assert/strict";
import { test } from "node:test";
import { diffDirs } from "../src/collectors/catalog.ts";
import { dropExcluded, parseHf, parseHfPosts } from "../src/collectors/social.ts";
import { itemProjectKey } from "../src/projects.ts";
import { loadConfig } from "../src/config.ts";
import { Db } from "../src/db.ts";
import type { Llm } from "../src/llm.ts";
import { storeItem } from "../src/pipeline/collect.ts";
import { spacesOverview } from "../src/pipeline/digest.ts";

test("Spaces overview: trending MCP Spaces are judged first, then one post lists the good ones", async () => {
  const cfg = loadConfig({ DATABASE_PATH: ":memory:", DRY_RUN: "true", LLM_MIN_INTERVAL_MS: "0" });
  const db = new Db(":memory:");
  const src = { id: Number(db.run("INSERT INTO sources(key, name, kind, platform, url, focused, created_at) VALUES('hf','hf','huggingface','huggingface','https://huggingface.co',1,?)", new Date().toISOString()).lastInsertRowid), platform: "huggingface" as const, focused: 1 };
  const spaces = ["a/background-removal", "b/wan-video", "c/whisper-asr", "d/old-junk"];
  for (const [i, id] of spaces.entries())
    storeItem(db, src, { url: `https://huggingface.co/spaces/${id}`, title: id, text: "gradio · Tags: mcp-server", link: `https://huggingface.co/spaces/${id}`, links: [], createdAt: null, metrics: { likes: 3000 - i * 500, trending_score: 100 - i * 20 } }, cfg);
  const verdict = (key: string, score: number, status: string) => ({
    project_keys: [key], name: key.split("/").pop(), url: "", author: "", category: "mcp", angle: "growing", what_it_does: "агент получает инструмент",
    for_non_programmers: true, summary: "", hype_score: score, stage: "взлетает", status, skip_reason: "",
  });
  const text = `🤗 <b>Spaces для вашего агента</b> — 11 декабря

Space с MCP-сервером — готовое приложение на Hugging Face, которое агент вызывает как инструмент.

1. <b>background-removal</b> — агент убирает фон с картинок
❤️ 3000 лайков
<a href="https://huggingface.co/spaces/a/background-removal">→ Space</a>

2. <b>wan-video</b> — агент генерирует видео
<a href="https://huggingface.co/spaces/b/wan-video">→ Space</a>

3. <b>whisper-asr</b> — агент распознаёт речь
<a href="https://huggingface.co/spaces/c/whisper-asr">→ Space</a>`;
  let calls = 0;
  const llm = {
    enabled: true,
    async json(o: { system: string; schema: { parse: (x: unknown) => unknown } }) {
      calls++;
      if (o.system.includes("Текущий режим: **scan**"))
        return o.schema.parse({ candidates: [
          verdict("hf:spaces/a/background-removal", 6, "digest_only"), verdict("hf:spaces/b/wan-video", 5, "digest_only"),
          verdict("hf:spaces/c/whisper-asr", 5, "digest_only"), verdict("hf:spaces/d/old-junk", 2, "skip"),
        ] });
      return { text };
    },
  } as unknown as Llm;
  const r = await spacesOverview(db, llm, cfg);
  assert.equal((r as { queued?: boolean }).queued, true, JSON.stringify(r));
  assert.equal((r as { items?: number }).items, 3, "the skipped Space is left out");
  assert.equal(calls, 2, "one scan batch, one text");
  const pub = db.get<{ kind: string; channel: string }>("SELECT kind, channel FROM publications")!;
  assert.deepEqual({ ...pub }, { kind: "spaces", channel: "dry-run" });
});

// Hugging Face sources (owner's request 2026-12-11), shapes as the Hub answered that day.

test("HF MCP Spaces: one item per Space, likes as the counter, NSFW / face-swap apps dropped", () => {
  const json = JSON.stringify([
    { id: "not-lain/background-removal", likes: 3016, trendingScore: 20, createdAt: "2024-05-01T00:00:00Z", sdk: "gradio", tags: ["gradio", "mcp-server"] },
    { id: "rdata92/qwen-image-21-uncensored", likes: 528, trendingScore: 151, tags: ["mcp-server"] },
    { id: "hugging-apps/bfs-best-face-swap", likes: 1264, trendingScore: 62, tags: ["mcp-server"] },
  ]);
  const items = dropExcluded(parseHf(json, "spaces"));
  assert.deepEqual(items.map((i) => i.url), ["https://huggingface.co/spaces/not-lain/background-removal"]);
  assert.equal(items[0].metrics.likes, 3016);
  assert.match(items[0].text, /mcp-server/);
  assert.equal(itemProjectKey(items[0]), "hf:spaces/not-lain/background-removal");
});

test("HF community posts: discussion items whose links attach them to the repo or Space they talk about", () => {
  const json = JSON.stringify({
    socialPosts: [
      {
        slug: "1", url: "/posts/alice/1", author: { name: "alice" }, numComments: 4, publishedAt: "2026-12-11T10:00:00Z",
        rawContent: "New Claude Code skill for TTS: https://github.com/alice/tts-skill. Try it!",
        reactions: [{ reaction: "👍", users: ["a", "b"], count: 2 }, { reaction: "🔥", users: ["c"], count: 1 }],
      },
      { slug: "2", url: "/posts/bob/2", rawContent: "Just release qwen4 9b already", reactions: [] },
    ],
    numTotalItems: 2,
  });
  const [a, b] = parseHfPosts(json);
  assert.equal(a.url, "https://huggingface.co/posts/alice/1");
  assert.deepEqual(a.links, ["https://github.com/alice/tts-skill"]);
  assert.deepEqual(a.metrics, { reposts: 3, comments: 4 });
  assert.equal(itemProjectKey(a), "gh:alice/tts-skill", "a post about a repo joins the repo's project");
  assert.equal(itemProjectKey(b), null, "a post that links nothing is a loose mention, never a project");
});

test("huggingface/skills folders: first run is a baseline, a new folder is a new-skill sighting of the repo", () => {
  let stored: string | undefined;
  const state = { get: () => stored, set: (v: string) => { stored = v; } };
  assert.deepEqual(diffDirs(["hf-cli", "huggingface-gradio"], "huggingface/skills", "skills", state), []);
  const items = diffDirs(["hf-cli", "huggingface-gradio", "huggingface-papers"], "huggingface/skills", "skills", state);
  assert.equal(items.length, 1);
  assert.equal(items[0].url, "https://github.com/huggingface/skills/tree/HEAD/skills/huggingface-papers");
  assert.equal(items[0].link, "https://github.com/huggingface/skills");
  assert.equal(itemProjectKey(items[0], false), "gh:huggingface/skills");
  assert.deepEqual(diffDirs(["hf-cli"], "huggingface/skills", "skills", state), [], "a removed folder is not news");
});
