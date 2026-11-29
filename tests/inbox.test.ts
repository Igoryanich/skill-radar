import assert from "node:assert/strict";
import { test } from "node:test";
import { parseInbox, parseOldRedditListing } from "../src/collectors/inbox.ts";
import { itemProjectKey } from "../src/projects.ts";

// Reddit by hand: the owner saves an old.reddit listing (Ctrl+S, HTML only), `inbox-reddit` turns it into
// inbox/<date>-reddit.json, and the inbox collector reads that file on every run.

const thing = (o: Record<string, string>, title: string, flair = "") =>
  `<div class=" thing link" data-type="link" ${Object.entries(o).map(([k, v]) => `data-${k}="${v}"`).join(" ")}>` +
  `<p class="title"><a class="title" href="#">${title}</a>${flair ? `<span class="linkflairlabel">${flair}</span>` : ""}</p></div>`;
const base = { author: "a", subreddit: "ClaudeCode", timestamp: "1795900000000", "comments-count": "4", score: "100", promoted: "false" };

test("old.reddit listing: skill posts and GitHub links kept, memes and general Claude Code chatter dropped", () => {
  const html = [
    thing({ ...base, permalink: "/r/ClaudeCode/comments/1/ready/", url: "https://github.com/shifulegend/claude-ready" }, "I distilled a guide into one /claude-ready setup skill", "Built with Claude"),
    thing({ ...base, permalink: "/r/ClaudeAI/comments/2/hr/", url: "https://i.redd.it/x.jpeg", score: "4508" }, "Time travel is now a required skill for Senior Engineers", "Humor"),
    thing({ ...base, permalink: "/r/ClaudeCode/comments/3/agents/", url: "https://www.reddit.com/r/ClaudeCode/comments/3/agents/" }, "Running 10 Claude Code agents 24/7: what harness do you use?"),
    thing({ ...base, permalink: "/r/ClaudeAI/comments/4/mcp/", url: "https://www.reddit.com/r/ClaudeAI/comments/4/mcp/", score: "21" }, "I checked what the top 20 MCP servers actually do on startup"),
    thing({ ...base, permalink: "/r/ClaudeCode/comments/5/sab/", url: "https://www.reddit.com/r/ClaudeCode/comments/5/sab/" }, "Is /sabotage just skill issue"),
    thing({ ...base, permalink: "/r/x/comments/6/ad/", url: "https://ads.example", promoted: "true" }, "Best skill marketplace (ad)"),
  ].join("\n");
  const items = parseOldRedditListing(html);
  assert.deepEqual(items.map((i) => i.url), [
    "https://www.reddit.com/r/ClaudeCode/comments/1/ready/",
    "https://www.reddit.com/r/ClaudeAI/comments/4/mcp/",
  ]);
  assert.deepEqual(items[0].links, ["https://github.com/shifulegend/claude-ready"]);
  assert.equal(items[0].upvotes, 100);
  assert.equal(items[0].created_at, new Date(1795900000000).toISOString());
  assert.deepEqual(items[1].links, [], "a self post has no outbound link");
});

test("inbox file → Reddit sightings linked to the repo; old files are ignored", () => {
  const now = Date.parse("2026-11-29T18:00:00Z");
  const file = JSON.stringify({
    source: "reddit",
    collected_at: "2026-11-29T16:05:00Z",
    items: [{ url: "https://www.reddit.com/r/ClaudeCode/comments/1/ready/", title: "claude-ready skill", subreddit: "ClaudeCode", created_at: "2026-11-28T23:00:00Z", upvotes: 100, comments: 4, links: ["https://github.com/shifulegend/claude-ready"] }],
  });
  const [it] = parseInbox(file, now);
  assert.equal(it.link, "https://github.com/shifulegend/claude-ready");
  assert.deepEqual(it.metrics, { upvotes: 100, comments: 4 });
  assert.match(it.text, /^r\/ClaudeCode: /);
  assert.equal(itemProjectKey(it), "gh:shifulegend/claude-ready", "the Reddit post joins the repo's project");
  assert.deepEqual(parseInbox(file, now + 4 * 86400_000), [], "older than 3 days → not read again");
  assert.throws(() => parseInbox(JSON.stringify({ source: "reddit", collected_at: "x", items: [{ url: "not a url", title: "t" }] })));
});
