import assert from "node:assert/strict";
import { test } from "node:test";
import type { RawItem } from "../src/collectors/types.ts";
import { loadConfig } from "../src/config.ts";
import { Db } from "../src/db.ts";
import type { Llm } from "../src/llm.ts";
import { buildCandidates, suspectInstalls, type Velocity } from "../src/pipeline/candidates.ts";
import { collectAll, storeItem } from "../src/pipeline/collect.ts";
import { maybeDigest, maybeWeekly, weekdayOf, weeklySelection } from "../src/pipeline/digest.ts";
import { postDecision, queuePosts, type ProjectRow, updateAllowed } from "../src/pipeline/editorial.ts";
import { applyScan, type Candidate, candidateSchema, conceptSkip, SCAN_VERSION } from "../src/pipeline/scan.ts";
import { systemPrompt } from "../src/prompt.ts";
import { localDate } from "../src/util.ts";

const H = 3600_000;
const ago = (h: number) => new Date(Date.now() - h * H).toISOString();
const REPO = "https://github.com/fahniazz/claude-shorts-skills";
const KEY = "gh:fahniazz/claude-shorts-skills";
const INSTALL = "npx skills add https://github.com/fahniazz/claude-shorts-skills --skill shorts-3d";

const cfg = loadConfig({
  DATABASE_PATH: ":memory:",
  DRY_RUN: "true",
  TELEGRAM_CHANNEL_ID: "@skill_radar",
  DIGEST_MIN_ITEMS: "1",
  LLM_MIN_INTERVAL_MS: "0",
});

function setup() {
  const db = new Db(":memory:");
  const src = (key: string, kind: string, platform: string, focused = 0) =>
    Number(db.run("INSERT INTO sources(key, name, kind, platform, url, focused, created_at) VALUES(?,?,?,?,?,?,?)", key, key, kind, platform, "https://example.org", focused, ago(0)).lastInsertRowid);
  const gh = { id: src("gh", "github_search", "github", 1), platform: "github" as const, focused: 1 };
  const hn = { id: src("hn", "hn", "hn"), platform: "hn" as const, focused: 0 };
  const skills = { id: src("skills", "skills_sh", "skills", 1), platform: "skills" as const, focused: 1 };
  const tg = { id: src("tg", "telegram", "telegram", 1), platform: "telegram" as const, focused: 1 };
  const repo: RawItem = {
    url: REPO, title: "fahniazz/claude-shorts-skills", text: "Claude Code skills that turn your PC into an animation studio",
    link: REPO, links: [], createdAt: ago(20), metrics: { stars: 400, forks: 30 },
  };
  storeItem(db, gh, repo, cfg);
  storeItem(db, hn, {
    url: "https://news.ycombinator.com/item?id=1", title: "Show HN: Claude Code skills that make YouTube Shorts",
    text: "", link: REPO, links: [], createdAt: ago(10), metrics: { points: 120, comments: 40 },
  }, cfg);
  storeItem(db, skills, {
    url: "https://www.skills.sh/fahniazz/claude-shorts-skills/shorts-3d", title: "claude-shorts-skills — skill «shorts-3d» on skills.sh trending (24h)",
    text: "…", link: REPO, links: [REPO], createdAt: null, metrics: { installs_24h: 800 }, installCommands: [INSTALL],
  }, cfg);
  // No link: attached to the skill by name, as a mention.
  storeItem(db, tg, {
    url: "https://t.me/claudedevolper/100", title: "Скиллы для Shorts в Claude Code", text: "Нашёл набор скиллов claude-shorts-skills",
    links: [], createdAt: ago(5), metrics: {},
  }, cfg);
  // Off topic → never a project.
  storeItem(db, { ...gh, focused: 0 }, { url: "https://github.com/x/json-parser", title: "x/json-parser", text: "Fast JSON parser", links: [], createdAt: ago(5), metrics: { stars: 5000 } }, cfg);
  // A fresh README row, so tests never go to the network.
  db.run(
    "INSERT INTO readmes(repo, fetched_at, excerpt, install, agents) VALUES(?,?,?,?,?)",
    "fahniazz/claude-shorts-skills", ago(0), "Four Claude Code skills for making vertical short videos.", JSON.stringify([INSTALL]), JSON.stringify(["Claude Code"]),
  );
  return { db, repo };
}

const candidate = (over: Partial<Candidate> = {}): Candidate => ({
  project_keys: [KEY], name: "Claude Shorts Skills", url: REPO, author: "fahniazz", category: "video_media", angle: "new_skill",
  what_it_does: "агент делает вертикальные Shorts", for_non_programmers: true, summary: "Скиллы для Shorts", hype_score: 7, stage: "взлетает",
  evidence: [], first_seen_at: "", source_of_first_signal: "github", why_viral: "Shorts без видеогенератора", limitations: "только Claude Code", risks: "",
  is_update: false, update_reason: "", status: "publish_post", skip_reason: "", ...over,
});

function stubLlm(texts: string[]): Llm & { calls: number } {
  let i = 0;
  return {
    enabled: true,
    get calls() {
      return i;
    },
    async json() {
      return { text: texts[Math.min(i++, texts.length - 1)] };
    },
  } as unknown as Llm & { calls: number };
}

const GOOD_POST = `<b>Claude Code научился делать Shorts</b>

Claude Shorts Skills — четыре скилла, с которыми агент собирает вертикальные ролики: 3D-мультфильмы и субтитры по словам. Автор — fahniazz.

🤖 <b>Для каких агентов:</b> Claude Code

📦 <b>Как поставить:</b> <code>${INSTALL}</code>

🔥 <b>Почему о нём говорят:</b> 400 звёзд у репозитория младше суток и 120 очков на Hacker News.

⚠️ <b>Ограничения:</b> в README назван только Claude Code.

👉 <a href="${REPO}">Скилл на GitHub</a>

#video_media #ClaudeCode`;

const V0: Velocity = { stars_24h: 40, stars_week: 0, hn_points: 0, reddit_upvotes: 0, hf_likes_24h: 0, installs_24h: 5000, installs_week: 0, repo_stars: 300, platforms: 1, mentions: 0, measured: true };

test("candidates: one skill across platforms; skills.sh listings are not an independent platform", () => {
  const { db } = setup();
  const c = buildCandidates(db, cfg);
  assert.equal(c.length, 1);
  assert.equal(c[0].project_key, KEY);
  assert.deepEqual(c[0].items.map((i) => i.source).sort(), ["github", "hn", "skills"]);
  assert.equal(c[0].mentions.length, 1, "the Telegram post, found by name");
  assert.equal(c[0].velocity.stars_24h, 400);
  assert.equal(c[0].velocity.hn_points, 120);
  assert.equal(c[0].velocity.installs_24h, 800);
  assert.equal(c[0].velocity.repo_stars, 400);
  assert.equal(c[0].velocity.platforms, 3, "github + hn + telegram; skills.sh does not count");
  assert.deepEqual(c[0].skill.install_commands, [INSTALL]);
  assert.deepEqual(c[0].skill.agents, ["Claude Code"]);
  assert.equal(c[0].skill.official, false);
});

test("official: by owner list or by the catalogue's flag", () => {
  const { db } = setup();
  const sk = { id: 3, platform: "skills" as const, focused: 1 };
  const gh = { id: 1, platform: "github" as const, focused: 1 };
  storeItem(db, sk, { url: "https://www.skills.sh/heygen-com/hyperframes/hyperframes", title: "hyperframes on skills.sh", text: "…", link: "https://github.com/heygen-com/hyperframes", links: [], createdAt: null, metrics: { installs_24h: 12000 } }, cfg);
  storeItem(db, sk, { url: "https://www.skills.sh/indie/flagged/x", title: "flagged on skills.sh", text: "…", link: "https://github.com/indie/flagged", links: [], createdAt: null, metrics: { installs_24h: 900 }, official: true }, cfg);
  for (const r of ["heygen-com/hyperframes", "indie/flagged"])
    storeItem(db, gh, { url: `https://github.com/${r}`, title: r, text: "skill", link: `https://github.com/${r}`, links: [], createdAt: ago(10), metrics: { stars: 900 } }, cfg);
  const by = new Map(buildCandidates(db, cfg).map((c) => [c.project_key, c.skill]));
  assert.deepEqual([by.get("gh:heygen-com/hyperframes")?.official, by.get("gh:heygen-com/hyperframes")?.official_by], [true, "heygen-com"]);
  assert.equal(by.get("gh:indie/flagged")?.official, true);
  assert.equal(by.get(KEY)?.official, false);
});

test("gamed installs: many installs, almost no stars → needs_check whatever the model says", () => {
  const v: Velocity = { ...V0, stars_24h: 0, installs_24h: 29000, repo_stars: 2, measured: false };
  assert.equal(suspectInstalls(v, cfg), true);
  assert.equal(suspectInstalls({ ...v, repo_stars: 500 }, cfg), false);
  assert.equal(suspectInstalls({ ...v, repo_stars: -1 }, cfg), false, "stars not measured yet → no verdict");
  assert.equal(suspectInstalls({ ...v, installs_24h: 300 }, cfg), false);
  assert.equal(suspectInstalls({ ...v, installs_24h: 0, installs_week: 5000 }, cfg), true, "weekly installs count too");

  const { db } = setup();
  const inputs = buildCandidates(db, cfg);
  inputs[0].velocity = { ...inputs[0].velocity, installs_24h: 50000, repo_stars: 3 };
  applyScan(db, inputs, [candidate({ hype_score: 9 })], cfg);
  assert.equal(db.get<{ status: string }>("SELECT status FROM projects WHERE key = ?", KEY)!.status, "needs_check");
});

test("scan verdicts are applied; merges follow the primary key; rescan is throttled", () => {
  const { db } = setup();
  db.run("INSERT INTO projects(key, name, url, first_seen, last_seen) VALUES('web:shorts.app','shorts.app','https://shorts.app',?,?)", ago(1), ago(0));
  db.run("INSERT INTO items(url, source_id, platform, title, project_key, first_seen, last_seen, metrics) VALUES('https://shorts.app', 1, 'github', 'site', 'web:shorts.app', ?, ?, '{\"stars\":10}')", ago(1), ago(0));
  const inputs = buildCandidates(db, cfg);
  const fake = { ...inputs[0], project_key: "web:shorts.app" };
  applyScan(db, [...inputs, fake], [candidate({ project_keys: ["web:shorts.app", KEY] })], cfg);
  const p = db.get<{ status: string; hype_score: number }>("SELECT status, hype_score FROM projects WHERE key = ?", KEY)!;
  assert.deepEqual({ ...p }, { status: "publish_post", hype_score: 7 });
  assert.equal(db.get<{ m: string }>("SELECT merged_into AS m FROM projects WHERE key = 'web:shorts.app'")!.m, KEY);
  assert.equal(buildCandidates(db, cfg).length, 0, "just scanned and not grown → not shown again");
});

test("post thresholds are enforced in code: score ≥ 6 plus independent reach (2 platforms or measured stars)", () => {
  const base: ProjectRow = { id: 1, key: "gh:a/b", name: "b", url: "https://github.com/a/b", scan: null, hype_score: 6, stage: "ранний сигнал", status: "publish_post", post_count: 0, last_post_at: null, last_post_message_id: null, published_metrics: null };
  const row = (c: Partial<Candidate>, velocity: Velocity = V0, extra: Partial<ProjectRow> = {}, version = SCAN_VERSION) => ({ ...base, ...extra, scan: JSON.stringify({ ...candidate(c), velocity, version }) });
  assert.equal(cfg.POST_THRESHOLD, 6, "owner's start value");
  assert.equal(cfg.MAX_POSTS_PER_DAY, 12, "owner's start value");
  assert.equal(postDecision(row({ hype_score: 6 }), cfg).ok, false, "only GitHub + catalogue installs → no reach");
  assert.equal(postDecision(row({ hype_score: 6 }, { ...V0, platforms: 2 }), cfg).ok, true, "a second independent platform");
  assert.equal(postDecision(row({ hype_score: 6 }, { ...V0, stars_24h: 150 }), cfg).ok, true, "measured star growth ≥ POST_MIN_STARS_24H");
  assert.equal(postDecision(row({ hype_score: 6 }, { ...V0, stars_24h: 150, measured: false }), cfg).ok, false, "unmeasured stars do not count");
  assert.equal(postDecision(row({ hype_score: 5 }, { ...V0, platforms: 3 }), cfg).ok, false, "below threshold");
  assert.equal(postDecision(row({ hype_score: 5, stage: "ранний сигнал" }, { ...V0, stars_24h: 400 }), cfg).ok, true, "early signal + anomalous speed");
  assert.equal(postDecision(row({ hype_score: 5, stage: "взлетает" }, { ...V0, stars_24h: 400 }), cfg).ok, false, "a 5 needs the early-signal rule");
  assert.equal(postDecision(row({ hype_score: 9, status: "needs_check" }, { ...V0, platforms: 3 }), cfg).ok, false);
  assert.equal(postDecision(row({ hype_score: 9, status: "skip" }, { ...V0, platforms: 3 }), cfg).ok, false);
  assert.equal(postDecision(row({ hype_score: 7, status: "digest_only" }, { ...V0, platforms: 2 }), cfg).ok, true, "the threshold is the code's, not the model's status");
  assert.equal(postDecision(row({ hype_score: 9 }, { ...V0, platforms: 2 }, {}, SCAN_VERSION - 1), cfg).ok, false, "a verdict from an older prompt is not acted on");
  assert.equal(postDecision(row({ hype_score: 8 }, { ...V0, platforms: 2 }, { post_count: 1 }), cfg).ok, false, "repeat without news");
  assert.deepEqual(postDecision(row({ hype_score: 8, is_update: true }, { ...V0, platforms: 2 }, { post_count: 1 }), cfg), { ok: true, update: true });
});

test("update rule: ≥3× growth, or a big update after the cooldown", () => {
  const { db } = setup();
  const p = (published: Record<string, number>, lastPostH: number, reason: string): ProjectRow => ({
    id: 1, key: KEY, name: "x", url: "", hype_score: 8, stage: "мейнстрим", status: "publish_post", post_count: 1,
    last_post_at: ago(lastPostH), last_post_message_id: 5, published_metrics: JSON.stringify(published),
    scan: JSON.stringify(candidate({ is_update: true, update_reason: reason })),
  });
  assert.equal(updateAllowed(db, p({ stars: 130 }, 2, ""), cfg), true, "400 / 130 ≥ 3");
  assert.equal(updateAllowed(db, p({ stars: 300 }, 2, "поддержка Codex"), cfg), false, "news but within cooldown");
  assert.equal(updateAllowed(db, p({ stars: 300 }, 60, "поддержка Codex"), cfg), true);
  assert.equal(updateAllowed(db, p({ stars: 300 }, 60, ""), cfg), false);
});

test("queuePosts: a checked post is queued once; invented figures and invented commands are rejected", async () => {
  const { db } = setup();
  applyScan(db, buildCandidates(db, cfg), [candidate()], cfg);
  const ok = await queuePosts(db, stubLlm([GOOD_POST]), cfg);
  assert.equal(ok.queued, 1, JSON.stringify(ok.rejected));
  const pub = db.get<{ channel: string; kind: string; extra: string }>("SELECT channel, kind, extra FROM publications")!;
  assert.equal(pub.channel, "dry-run");
  assert.equal(JSON.parse(pub.extra).link_preview_options.url, REPO);
  assert.equal((await queuePosts(db, stubLlm([GOOD_POST]), cfg)).queued, 0, "same skill, same version → no duplicate");

  const fresh = setup().db;
  applyScan(fresh, buildCandidates(fresh, cfg), [candidate()], cfg);
  const llm = stubLlm([GOOD_POST.replace("400 звёзд", "50 000 звёзд")]);
  const bad = await queuePosts(fresh, llm, cfg);
  assert.equal(bad.queued, 0);
  assert.equal(llm.calls, 2, "one corrective retry");
  assert.match(bad.rejected[0], /50000/);

  const third = setup().db;
  applyScan(third, buildCandidates(third, cfg), [candidate()], cfg);
  const cmd = await queuePosts(third, stubLlm([GOOD_POST.replace(INSTALL, "npx skills add fahniazz/claude-shorts-skills")]), cfg);
  assert.equal(cmd.queued, 0);
  assert.match(cmd.rejected[0], /install_commands/);
});

test("queuePosts: an official skill's post must say «официальный»", async () => {
  const { db } = setup();
  db.run("UPDATE items SET extra = json_set(extra, '$.official', json('true')) WHERE platform = 'skills'");
  applyScan(db, buildCandidates(db, cfg), [candidate()], cfg);
  const without = await queuePosts(db, stubLlm([GOOD_POST]), cfg);
  assert.equal(without.queued, 0);
  assert.match(without.rejected[0], /официальный/);
  const withMark = await queuePosts(db, stubLlm([GOOD_POST.replace("Автор — fahniazz.", "Официальный скилл, автор — fahniazz.")]), cfg);
  assert.equal(withMark.queued, 1, JSON.stringify(withMark.rejected));
});

test("digest: built once a day from scanned skills", async () => {
  const { db } = setup();
  applyScan(db, buildCandidates(db, cfg), [candidate({ status: "digest_only", hype_score: 5 })], cfg);
  const digest = `<b>🧰 Скиллы дня</b>

1. <b>Claude Shorts Skills</b> — агент делает вертикальные Shorts с 3D-мультфильмами
🔥 400 звёзд у репозитория младше суток
<a href="${REPO}">→ скилл</a>`;
  const r = await maybeDigest(db, stubLlm([digest]), cfg, true);
  assert.equal((r as { queued?: boolean }).queued, true);
  assert.equal(db.get<{ n: number }>("SELECT count(*) AS n FROM publications WHERE kind = 'digest'")!.n, 1);
});

test("system prompt: every variable is filled, thresholds come from config", () => {
  for (const mode of ["scan", "single_post", "daily_digest", "weekly_digest", "spaces_digest"] as const) {
    const p = systemPrompt(cfg, mode);
    assert.doesNotMatch(p, /\{\{/);
    assert.match(p, /HyperFrames/);
    assert.match(p, new RegExp(`Текущий режим: \\*\\*${mode}\\*\\*`));
    assert.match(p, /HYPE_SCORE ≥ 6/);
    assert.match(p, /не больше 12 постов/);
  }
  assert.match(systemPrompt({ ...cfg, POST_THRESHOLD: 8 }, "scan"), /HYPE_SCORE ≥ 8/);
});

test("switching DRY_RUN off: skills drafted in test mode still get their real post", async () => {
  const { db } = setup();
  applyScan(db, buildCandidates(db, cfg), [candidate()], cfg);
  assert.equal((await queuePosts(db, stubLlm([GOOD_POST]), cfg)).queued, 1);
  const live = { ...cfg, DRY_RUN: false };
  assert.equal((await queuePosts(db, stubLlm([GOOD_POST]), live)).queued, 1);
  assert.deepEqual(db.all<{ channel: string }>("SELECT channel FROM publications ORDER BY id").map((r) => r.channel), ["dry-run", "@skill_radar"]);
});

test("scan schema: category and the editorial fields are required, never silently defaulted", () => {
  const base = candidate({});
  assert.equal(candidateSchema.parse({ ...base, category: "Video Media" }).category, "video_media");
  assert.equal(candidateSchema.safeParse({ ...base, category: "crypto" }).success, false);
  assert.equal(candidateSchema.safeParse({ ...base, category: undefined }).success, false);
  assert.equal(candidateSchema.safeParse({ ...base, what_it_does: undefined }).success, false);
  assert.equal(candidateSchema.safeParse({ ...base, for_non_programmers: undefined }).success, false);
});

test("concept: not-a-skill and news are skipped in code; official skills are in scope", () => {
  assert.equal(conceptSkip(candidate()), null);
  assert.ok(conceptSkip(candidate({ category: "other" })));
  assert.ok(conceptSkip(candidate({ angle: "news" })));
  assert.equal(conceptSkip(candidate({ angle: "big_update" })), null);
  const { db } = setup();
  applyScan(db, buildCandidates(db, cfg), [candidate({ angle: "news", status: "publish_post" })], cfg);
  assert.equal(db.get<{ status: string }>("SELECT status FROM projects WHERE key = ?", KEY)!.status, "skip");
});

test("a skill judged by an older prompt version is rescanned at once", () => {
  const { db } = setup();
  applyScan(db, buildCandidates(db, cfg), [candidate()], cfg);
  assert.equal(buildCandidates(db, cfg).length, 0);
  db.run("UPDATE projects SET scan = json_set(scan, '$.version', ?) WHERE key = ?", SCAN_VERSION - 1, KEY);
  assert.equal(buildCandidates(db, cfg).length, 1);
});

test("posts are spread out: one per run and none within MIN_POST_GAP_MINUTES of the last", async () => {
  const { db } = setup();
  applyScan(db, buildCandidates(db, cfg), [candidate()], cfg);
  db.run("INSERT INTO publications(key, channel, kind, text, status, priority, created_at) VALUES('post:x:0', 'dry-run', 'post', 't', 'sent', 0, ?)", ago(0.5));
  const early = await queuePosts(db, stubLlm([GOOD_POST]), cfg);
  assert.equal(early.room, 0, "30 min after the last post → wait");
  const later = await queuePosts(db, stubLlm([GOOD_POST]), cfg, Date.now() + 26 * 60_000);
  assert.equal(later.room, 1, "56 min after → one post, not a burst");
  assert.equal(later.queued, 1);
});

test("daily cap: no more than MAX_POSTS_PER_DAY posts", async () => {
  const { db } = setup();
  applyScan(db, buildCandidates(db, cfg), [candidate()], cfg);
  const capped = { ...cfg, MIN_POST_GAP_MINUTES: 0, MAX_POSTS_PER_DAY: 2 };
  const now = Date.now();
  for (const i of [1, 2]) db.run("INSERT INTO publications(key, channel, kind, text, status, priority, created_at) VALUES(?, 'dry-run', 'post', 't', 'sent', 0, ?)", `post:x:${i}`, new Date(now - i * 60_000).toISOString());
  const r = await queuePosts(db, stubLlm([GOOD_POST]), capped, now);
  // Meaningful only when both posts fall on today's local date (not in the first minutes after local midnight).
  if (localDate(cfg.TIMEZONE, new Date(now - 2 * 60_000)) === localDate(cfg.TIMEZONE, new Date(now))) assert.equal(r.room, 0);
});

test("weekly top: only on Sunday (WEEKLY_WEEKDAY), top of 7 days incl. skills we posted about", async () => {
  assert.equal(weekdayOf("2026-11-29"), 0, "29 Nov 2026 is a Sunday");
  assert.equal(weekdayOf("2026-11-30"), 1);
  const { db } = setup();
  applyScan(db, buildCandidates(db, cfg), [candidate({ status: "digest_only", hype_score: 6 })], cfg);
  const add = (key: string, scan: Partial<Candidate> & { version: number }, row: { status: string; hype: number; posts?: number; postAgoH?: number; msg?: number }) =>
    db.run(
      `INSERT INTO projects(key, name, url, first_seen, last_seen, last_scan_at, scan, hype_score, stage, status, post_count, last_post_at, last_post_message_id)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      key, key, `https://github.com/${key.slice(3)}`, ago(100), ago(1), ago(30), JSON.stringify({ ...candidate({ project_keys: [key] }), ...scan }),
      row.hype, "взлетает", row.status, row.posts ?? 0, row.postAgoH === undefined ? null : ago(row.postAgoH), row.msg ?? null,
    );
  add("gh:indie/posted", { version: SCAN_VERSION, status: "skip" }, { status: "skip", hype: 9, posts: 1, postAgoH: 48, msg: 7 });
  add("gh:indie/notaskill", { version: SCAN_VERSION, category: "other" }, { status: "digest_only", hype: 9 });
  add("gh:indie/skipped", { version: SCAN_VERSION, status: "skip" }, { status: "skip", hype: 9 });
  assert.deepEqual(weeklySelection(db, cfg).map((x) => x.p.key), ["gh:indie/posted", KEY]);

  const text = `<b>🏆 Топ скиллов недели</b>

1. <b>posted</b> — скилл недели
📈 обсуждали всю неделю
<a href="https://github.com/indie/posted">→ скилл</a> · <a href="https://t.me/skill_radar/7">наш пост</a>

2. <b>Claude Shorts Skills</b> — агент делает Shorts
📈 400 звёзд за неделю
<a href="${REPO}">→ скилл</a>`;
  const weekly = { ...cfg, WEEKLY_MIN_ITEMS: 2 };
  const r = await maybeWeekly(db, stubLlm([text]), weekly, true);
  assert.equal((r as { queued?: boolean }).queued, true);
  // Not forced: only on the configured weekday (here: an evening that is not that weekday).
  db.kvSet("weekly:last:dry-run", "2000-01-01");
  const notToday = { ...weekly, DIGEST_HOUR_LOCAL: 0, WEEKLY_WEEKDAY: (weekdayOf(localDate(cfg.TIMEZONE, new Date())) + 1) % 7 };
  assert.deepEqual(await maybeWeekly(db, stubLlm([text]), notToday, false), { skipped: "not the weekly day" });
});

test("collect: only one Reddit source per run, the least recently fetched first", async () => {
  const db = new Db(":memory:");
  for (const k of ["r-a", "r-b"])
    db.run("INSERT INTO sources(key, name, kind, platform, url, focused, enabled, created_at) VALUES(?,?,?,?,?,1,1,?)", k, k, "reddit", "reddit", `https://www.reddit.com/r/${k}/top/.rss`, ago(0));
  db.run("UPDATE sources SET last_fetch_at = ? WHERE key = 'r-a'", ago(1));
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (u: string | URL) => {
    asked.push(String(u));
    return new Response("<feed xmlns='http://www.w3.org/2005/Atom'><title>t</title></feed>", { status: 200 });
  }) as typeof fetch;
  try {
    const s = await collectAll(db, cfg);
    assert.equal(s.sources, 1);
    assert.deepEqual(asked.map((u) => new URL(u).pathname), ["/r/r-b/top/.rss"]);
  } finally {
    globalThis.fetch = realFetch;
  }
});
