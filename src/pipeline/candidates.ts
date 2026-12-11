import type { Metrics, Platform } from "../collectors/types.ts";
import type { Config } from "../config.ts";
import { type Db, json } from "../db.ts";
import { growthRatio, itemDeltas, projectHeadline } from "../metrics.ts";
import { nameMentioned, officialOwner, projectKeyOf } from "../projects.ts";
import { readmeOf } from "../readme.ts";
import { hoursAgo } from "../util.ts";
import type { ItemExtra } from "./collect.ts";
// Used at call time only, so the scan.ts ↔ candidates.ts import cycle is harmless.
import { SCAN_VERSION } from "./scan.ts";

interface ItemRow {
  id: number;
  url: string;
  platform: Platform;
  title: string;
  text: string;
  author: string | null;
  link: string | null;
  links: string;
  item_created_at: string | null;
  last_seen: string;
  metrics: string;
  extra: string;
}

export interface InputItem {
  source: Platform;
  url: string;
  title: string;
  text: string;
  author?: string;
  fetched_at: string;
  metrics: {
    current: Metrics;
    delta_24h?: Record<string, unknown>;
    delta_72h?: Record<string, unknown>;
    item_created_at: string | null;
  };
}

/** What we know about the skill itself, from its README and catalogue pages (collected, never model-written). */
export interface SkillFacts {
  official: boolean;
  official_by?: string;
  agents: string[];
  install_commands: string[];
  readme_excerpt?: string;
  /** Days since the repo was created (GitHub's created_at); absent when unknown. */
  repo_age_days?: number;
}

export interface ProjectInput {
  project_key: string;
  project_url: string;
  items: InputItem[];
  mentions: { source: Platform; url: string; title: string; created_at: string | null; metrics?: Metrics }[];
  skill: SkillFacts;
  previous?: { hype_score: number | null; stage: string | null; status: string; post_count: number; last_post_at: string | null; metrics_at_last_post: Record<string, number> };
  /** Code-side velocity summary (what the "anomalous speed" and "gamed installs" rules check). */
  velocity: Velocity;
}

export interface Velocity {
  stars_24h: number;
  stars_week: number; // GitHub Trending weekly figure — ranking only, never "anomalous speed"
  hn_points: number;
  reddit_upvotes: number;
  hf_likes_24h: number;
  hf_trending?: number; // the Hub's own trendingScore of a Space — ranking only, never "anomalous speed"
  installs_24h: number; // skills.sh (site's own figure, gameable) — context and ranking only
  installs_week: number;
  repo_stars: number; // current total stars of the repo (for the gamed-installs check); -1 = not measured yet
  platforms: number; // independent platforms: skills.sh and catalogues do not count
  mentions: number;
  measured: boolean; // at least one real counter delta (not just a list position)
}

/** Heuristic pre-ranking so the model sees the 30 most promising skills, not 600. Not the hype score. */
export function preScore(v: Velocity): number {
  return (
    Math.max(v.stars_24h, v.stars_week / 7) / 60 +
    v.hn_points / 40 +
    v.reddit_upvotes / 100 +
    v.hf_likes_24h / 40 +
    // A Space high in the Hub's own trending list is looked at before its 24h like growth can be measured
    // (trendingScore ≈ 20–150 for the top MCP Spaces on 2026-12-11).
    Math.min((v.hf_trending ?? 0) / 20, 3) +
    Math.max(0, v.platforms - 1) * 1.5 +
    Math.min(v.mentions, 5) +
    // A catalogue listing gets a skill looked at once, never more than that: installs are gamed.
    (v.installs_24h > 0 || v.installs_week > 0 ? 1 : 0)
  );
}

export function isAnomalous(v: Velocity, cfg: Config): boolean {
  return (
    v.measured &&
    (v.stars_24h >= cfg.ANOMALY_STARS_24H ||
      v.hn_points >= cfg.ANOMALY_HN_POINTS_24H ||
      v.reddit_upvotes >= cfg.ANOMALY_REDDIT_24H ||
      v.hf_likes_24h >= cfg.ANOMALY_HF_LIKES_24H)
  );
}

/** Many installs on skills.sh while the repo has almost no stars: the signature of an install farm. */
export function suspectInstalls(v: Velocity, cfg: Config): boolean {
  return Math.max(v.installs_24h, v.installs_week) >= cfg.SUSPECT_INSTALLS && v.repo_stars >= 0 && v.repo_stars < cfg.SUSPECT_MAX_STARS;
}

const num = (x: unknown) => (typeof x === "number" ? x : 0);
const NOT_INDEPENDENT: Platform[] = ["skills", "catalog"];

export function skillFacts(
  db: Db,
  key: string,
  rows: { extra: string; platform: Platform; item_created_at: string | null }[],
  now = Date.now(),
): SkillFacts {
  const extras = rows.map((r) => json<ItemExtra>(r.extra, {}));
  const readme = key.startsWith("gh:") ? readmeOf(db, key.slice(3)) : null;
  const owner = officialOwner(key);
  const official = !!owner || extras.some((e) => e.official);
  // The repo itself is the github sighting whose own created_at is known (Search API and the refresh report it).
  const created = rows.filter((r) => r.platform === "github" && r.item_created_at).map((r) => Date.parse(r.item_created_at!)).sort()[0];
  return {
    ...(created ? { repo_age_days: Math.max(0, Math.floor((now - created) / 86400_000)) } : {}),
    official,
    ...(official ? { official_by: owner ?? key.slice(key.indexOf(":") + 1).split("/")[0] } : {}),
    agents: readme?.agents ?? [],
    install_commands: [...new Set([...(readme?.install ?? []), ...extras.flatMap((e) => e.install ?? [])])].slice(0, 5),
    ...(readme?.excerpt ? { readme_excerpt: readme.excerpt.slice(0, 700) } : {}),
  };
}

/** `only` limits the candidates to some project keys (the Spaces overview judges HF Spaces on its own). */
export function buildCandidates(db: Db, cfg: Config, opts: { only?: (key: string) => boolean; limit?: number } = {}): ProjectInput[] {
  const since = hoursAgo(cfg.ITEM_WINDOW_HOURS);
  const projects = db.all<{
    key: string; url: string; last_scan_at: string | null; last_scan_metrics: string | null; hype_score: number | null;
    stage: string | null; status: string; post_count: number; last_post_at: string | null; published_metrics: string | null; version: number | null;
    scanned_platforms: number | null;
  }>(
    `SELECT key, url, json_extract(scan, '$.version') AS version, json_extract(scan, '$.velocity.platforms') AS scanned_platforms, last_scan_at, last_scan_metrics, hype_score, stage, status, post_count, last_post_at, published_metrics
     FROM projects WHERE merged_into IS NULL AND last_seen >= ?`,
    since,
  );
  // Context mentions: press, Telegram, blog posts that link nowhere specific.
  const loose = db.all<ItemRow>(
    `SELECT id, url, platform, title, text, author, link, links, item_created_at, last_seen, metrics, extra FROM items
     WHERE project_key IS NULL AND last_seen >= ? AND (item_created_at IS NULL OR item_created_at >= ?)`,
    since, since,
  );
  const out: (ProjectInput & { pre: number })[] = [];
  for (const p of projects) {
    // The project exists because one sighting was on topic; its other sightings count even without keywords.
    const rows = db.all<ItemRow>(
      `SELECT id, url, platform, title, text, author, link, links, item_created_at, last_seen, metrics, extra FROM items
       WHERE project_key = ? AND last_seen >= ? ORDER BY last_seen DESC LIMIT 8`,
      p.key, since,
    );
    if (!rows.length) continue;
    const name = p.key.slice(p.key.indexOf(":") + 1).split("/").pop() ?? "";
    const mentions = loose
      .filter((m) => json<string[]>(m.links, []).some((l) => projectKeyOf(l) === p.key) || nameMentioned(name, `${m.title} ${m.text}`))
      .slice(0, 8);
    const items: InputItem[] = rows.map((r) => {
      const current = json<Metrics>(r.metrics, {});
      return {
        source: r.platform,
        url: r.url,
        title: r.title,
        text: r.text.slice(0, 400),
        ...(r.author ? { author: r.author } : {}),
        fetched_at: r.last_seen,
        metrics: { current, ...itemDeltas(db, r.id, r.platform, current, r.item_created_at), item_created_at: r.item_created_at },
      };
    });
    const v: Velocity = {
      stars_24h: 0, stars_week: 0, hn_points: 0, reddit_upvotes: 0, hf_likes_24h: 0, installs_24h: 0, installs_week: 0,
      repo_stars: -1, platforms: 0, mentions: mentions.length, measured: false,
    };
    const platforms = new Set<string>([...items.map((i) => i.source), ...mentions.map((m) => m.platform)].filter((x) => !NOT_INDEPENDENT.includes(x as Platform)));
    v.platforms = platforms.size;
    for (const it of items) {
      const d = it.metrics.delta_24h ?? {};
      const c = it.metrics.current;
      const fresh = it.metrics.item_created_at && it.metrics.item_created_at >= hoursAgo(24);
      if (it.source === "github") {
        const s = Math.max(num(d.stars), num(c.stars_today));
        if (s > v.stars_24h) v.stars_24h = s;
        v.stars_week = Math.max(v.stars_week, num(c.stars_week), num((it.metrics.delta_72h ?? {}).stars));
        if (typeof c.stars === "number") v.repo_stars = Math.max(v.repo_stars, c.stars);
        if (num(d.stars) > 0 || num(c.stars_today) > 0) v.measured = true;
      } else if (it.source === "hn") {
        const pts = d.points !== undefined ? num(d.points) : fresh ? num(c.points) : 0;
        v.hn_points = Math.max(v.hn_points, pts);
        if (pts > 0) v.measured = true;
      } else if (it.source === "reddit") {
        const up = d.upvotes !== undefined ? num(d.upvotes) : fresh ? num(c.upvotes) : 0;
        v.reddit_upvotes = Math.max(v.reddit_upvotes, up);
        if (up > 0) v.measured = true;
      } else if (it.source === "huggingface") {
        const l = num(d.likes);
        v.hf_likes_24h = Math.max(v.hf_likes_24h, l);
        v.hf_trending = Math.max(v.hf_trending ?? 0, num(c.trending_score));
        if (l > 0) v.measured = true;
      } else if (it.source === "skills") {
        v.installs_24h = Math.max(v.installs_24h, num(c.installs_24h));
        v.installs_week = Math.max(v.installs_week, num(c.installs_week));
      }
    }
    const headline = projectHeadline(db, p.key);
    // Rescan throttle: a project already judged recently is shown again only if it grew noticeably.
    // A verdict from an older prompt version is redone at once.
    // A new independent platform since the last verdict (e.g. a Reddit thread about a repo) is exactly the reach
    // signal the post threshold needs, so the skill is judged again at once, like a stale verdict.
    const stale = p.last_scan_at !== null && (p.version !== SCAN_VERSION || v.platforms > (p.scanned_platforms ?? v.platforms));
    if (!stale && p.last_scan_at && p.last_scan_at >= hoursAgo(cfg.RESCAN_HOURS) && growthRatio(json(p.last_scan_metrics, {}), headline) < cfg.RESCAN_GROWTH)
      continue;
    if (!stale && p.status === "skip" && growthRatio(json(p.last_scan_metrics, {}), headline) < cfg.UPDATE_GROWTH) continue;
    const pre = preScore(v);
    if (pre < 1) continue;
    out.push({
      project_key: p.key,
      project_url: p.url,
      items,
      mentions: mentions.map((m) => ({
        source: m.platform, url: m.url, title: m.title, created_at: m.item_created_at,
        ...(Object.keys(json<Metrics>(m.metrics, {})).length ? { metrics: json<Metrics>(m.metrics, {}) } : {}),
      })),
      skill: skillFacts(db, p.key, rows),
      ...(p.last_scan_at || p.post_count
        ? { previous: { hype_score: p.hype_score, stage: p.stage, status: p.status, post_count: p.post_count, last_post_at: p.last_post_at, metrics_at_last_post: json(p.published_metrics, {}) } }
        : {}),
      velocity: v,
      pre,
    });
  }
  return out
    .filter((c) => !opts.only || opts.only(c.project_key))
    .sort((a, b) => b.pre - a.pre)
    .slice(0, opts.limit ?? cfg.MAX_SCAN_CANDIDATES)
    .map(({ pre: _pre, ...rest }) => rest);
}
