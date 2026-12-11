import assert from "node:assert/strict";
import { test } from "node:test";
import { diffDirs } from "../src/collectors/catalog.ts";
import { dropExcluded, parseHf, parseHfPosts } from "../src/collectors/social.ts";
import { itemProjectKey } from "../src/projects.ts";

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
