import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSkillsMp } from "../src/collectors/catalog.ts";
import { loadConfig } from "../src/config.ts";
import { Db } from "../src/db.ts";
import { buildCandidates, skillFacts, type Velocity } from "../src/pipeline/candidates.ts";
import { storeItem } from "../src/pipeline/collect.ts";
import { postDecision, type ProjectRow } from "../src/pipeline/editorial.ts";
import { applyScan, type Candidate, SCAN_VERSION } from "../src/pipeline/scan.ts";
import { Telegram } from "../src/telegram.ts";

test("a new independent platform (a Reddit thread about the repo) gets the skill judged again at once", () => {
  const db = new Db(":memory:");
  const src = (key: string, platform: string) =>
    ({ id: Number(db.run("INSERT INTO sources(key, name, kind, platform, url, focused, created_at) VALUES(?,?,?,?,?,1,?)", key, key, "x", platform, "https://example.org", new Date().toISOString()).lastInsertRowid), platform: platform as "github", focused: 1 });
  const repo = "https://github.com/shifulegend/claude-ready";
  storeItem(db, src("gh", "github"), { url: repo, title: "shifulegend/claude-ready", text: "skill", link: repo, links: [], createdAt: new Date(Date.now() - 20 * 3600_000).toISOString(), metrics: { stars: 76 } }, cfg);
  db.run("INSERT INTO readmes(repo, fetched_at) VALUES('shifulegend/claude-ready', ?)", new Date().toISOString());
  const first = buildCandidates(db, cfg);
  applyScan(db, first, [cand({ project_keys: ["gh:shifulegend/claude-ready"], hype_score: 5, status: "digest_only" })], cfg);
  assert.equal(buildCandidates(db, cfg).length, 0, "just judged, nothing new");
  storeItem(db, { ...src("inbox", "reddit"), platform: "reddit" as "github" }, {
    url: "https://www.reddit.com/r/ClaudeCode/comments/1/ready/", title: "one /claude-ready setup skill", text: "", link: repo, links: [repo],
    createdAt: new Date(Date.now() - 19 * 3600_000).toISOString(), metrics: { upvotes: 100, comments: 4 },
  }, cfg);
  const again = buildCandidates(db, cfg);
  assert.equal(again.length, 1);
  assert.equal(again[0].velocity.platforms, 2);
});

// Fixes after the first live run (2026-11-29): new skills first, skillsmp's official API, Telegram check.

const cfg = loadConfig({ DATABASE_PATH: ":memory:", TELEGRAM_CHANNEL_ID: "@skill_radar" });
const D = 86400_000;

const v: Velocity = { stars_24h: 800, stars_week: 0, hn_points: 0, reddit_upvotes: 0, hf_likes_24h: 0, installs_24h: 0, installs_week: 0, repo_stars: 300000, platforms: 1, mentions: 0, measured: true };
const cand = (over: Partial<Candidate>): Candidate => ({
  project_keys: ["gh:obra/superpowers"], name: "Superpowers", url: "", author: "", category: "pack", angle: "growing",
  what_it_does: "методология разработки", for_non_programmers: false, summary: "", hype_score: 7, stage: "взлетает", evidence: [],
  first_seen_at: "", source_of_first_signal: "", why_viral: "", limitations: "", risks: "", is_update: false, update_reason: "",
  status: "publish_post", skip_reason: "", ...over,
});
const row = (c: Partial<Candidate>, age: number | undefined): ProjectRow => ({
  id: 1, key: "gh:obra/superpowers", name: "x", url: "", hype_score: 7, stage: "взлетает", status: "publish_post", post_count: 0,
  last_post_at: null, last_post_message_id: null, published_metrics: null,
  scan: JSON.stringify({ ...cand(c), velocity: v, version: SCAN_VERSION, skill: { official: false, agents: [], install_commands: [], ...(age === undefined ? {} : { repo_age_days: age }) } }),
});

test("new skills first: a repo older than OLD_SKILL_DAYS gets a post only for a big update", () => {
  assert.equal(cfg.OLD_SKILL_DAYS, 60);
  assert.equal(postDecision(row({}, 12), cfg).ok, true, "young and fast");
  const old = postDecision(row({}, 416), cfg);
  assert.equal(old.ok, false, "a year-old pack growing in Trending is not news");
  assert.match((old as { reason: string }).reason, /416 days old/);
  assert.equal(postDecision(row({ angle: "big_update" }, 416), cfg).ok, true, "a big update of a known skill is");
  assert.equal(postDecision(row({}, undefined), cfg).ok, true, "unknown age is not held against a skill");
});

test("repo age comes from the GitHub sighting's created_at", () => {
  const db = new Db(":memory:");
  const now = Date.parse("2026-11-29T12:00:00Z");
  const f = skillFacts(db, "gh:a/b", [
    { extra: "{}", platform: "skills", item_created_at: null },
    { extra: "{}", platform: "github", item_created_at: new Date(now - 11.5 * D).toISOString() },
    { extra: "{}", platform: "hn", item_created_at: new Date(now - 1 * D).toISOString() },
  ], now);
  assert.equal(f.repo_age_days, 11);
  assert.equal(skillFacts(db, "gh:a/b", [{ extra: "{}", platform: "skills", item_created_at: null }], now).repo_age_days, undefined);
});

test("skillsmp official API v1: data.skills shape, one item per repo, no ageing out by updatedAt", () => {
  const json = JSON.stringify({
    success: true,
    data: {
      skills: [
        { id: "1", name: "maintain-skill", author: "OpenSAE", githubUrl: "https://github.com/OpenSAE/EverResearch/tree/main/.agents/skills/maintain-skill", stars: 120, updatedAt: 1795400872 },
        { id: "2", name: "maintain-skill", author: "OpenSAE", githubUrl: "https://github.com/OpenSAE/EverResearch/tree/main/plugins/x/skills/maintain-skill", stars: 120, updatedAt: 1795400872 },
        { id: "3", name: "rstack", author: "r", githubUrl: "https://github.com/r/rstack/tree/main", stars: 2, updatedAt: 1795400872 },
      ],
      pagination: { page: 1, limit: 50 },
    },
  });
  const items = parseSkillsMp(json, { minStars: 20 });
  assert.equal(items.length, 1);
  assert.equal(items[0].link, "https://github.com/OpenSAE/EverResearch");
  assert.equal(items[0].createdAt, null);
  assert.match(items[0].text, /Updated 2026-11-/);
});

function stubTelegram(answers: Record<string, unknown>) {
  const real = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (u: string | URL) => {
    const method = String(u).split("/").pop()!;
    asked.push(method);
    const result = answers[method];
    const body = result instanceof Error ? { ok: false, error_code: 400, description: result.message } : { ok: true, result };
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { asked, restore: () => (globalThis.fetch = real) };
}

test("Telegram check: read-only, reports channel, admin rights and problems", async () => {
  const tg = new Telegram("123:abc");
  let s = stubTelegram({ getMe: { id: 7, username: "skill_radar_bot" }, getChat: { title: "Скилл-радар", type: "channel" }, getChatMember: { status: "administrator", can_post_messages: true, can_edit_messages: true } });
  try {
    const ok = await tg.check("@skill_radar");
    assert.deepEqual(ok, { ok: true, bot: "skill_radar_bot", chat: "Скилл-радар", status: "administrator", can_post: true, can_pin: true, problems: [] });
    assert.deepEqual(s.asked, ["getMe", "getChat", "getChatMember"], "nothing is sent");
  } finally {
    s.restore();
  }
  s = stubTelegram({ getMe: { id: 7 }, getChat: { title: "Скилл-радар", type: "channel" }, getChatMember: { status: "member" } });
  try {
    const member = await tg.check("@skill_radar");
    assert.equal(member.ok, false);
    assert.match(member.problems[0], /not an administrator/);
  } finally {
    s.restore();
  }
  s = stubTelegram({ getMe: { id: 7 }, getChat: new Error("Bad Request: chat not found") });
  try {
    const missing = await tg.check("@wrong_name");
    assert.equal(missing.ok, false);
    assert.match(missing.problems[0], /chat not found/);
  } finally {
    s.restore();
  }
  assert.deepEqual(await tg.check(""), { ok: false, problems: ["TELEGRAM_CHANNEL_ID is empty"] });
});
