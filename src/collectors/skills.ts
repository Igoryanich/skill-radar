import { fetchText } from "../http.ts";
import type { Collector, Metrics, RawItem } from "./types.ts";

// ── skills.sh — the largest public catalogue of agent skills (Claude Code, Codex, Cursor, Gemini CLI…) ──────
// No API: every list page embeds its rows as JSON in the Next.js payload (quotes escaped as \"). Checked live
// on 2026-11-29, three useful pages, one row shape each:
//   /trending  "Trending (24h)"  {"source","skillId","name","installs"}                       installs in 24 h
//   /hot       "Hot — right now" {"source","skillId","name","installs","installsYesterday","change"}  last hour
//   /          all time          {"source","skillId","name","installs","weeklyInstalls":[8 weeks],"isOfficial"?}
// A source is a GitHub repo ("owner/repo") or a site ("proseify.xyz"). Each repo becomes one item that links to
// the repo, so the skill joins the repo's project and the repo's own star growth is measured as usual.
// The site shows the install command `npx skills add https://github.com/<source> --skill <skillId>` on every
// skill page; that exact command is passed on as collected data (only for GitHub sources).
//
// Install counts are gamed: in Nov 2026 a farm of identical "superpowers" clones (ai-video-generation,
// twitter-automation… under a dozen owners) sat near the top, each also carrying one or two copied real skills.
// A repo where at least half of the listed skills are listed by MIN_CLONE_OWNERS+ owners is treated as a clone
// and dropped. Only the top TOP_N repos are kept: a listing adds a sighting, so more would crowd the scan.

const MIN_CLONE_OWNERS = 3;
const TOP_N = 25;
// /hot counts one hour: below this the list is noise (on a quiet hour every row has 2 installs).
const HOT_MIN_INSTALLS_1H = 20;
// All-time list: only rows that are rising this week are news — at least this many installs in the latest week
// and RISE_RATIO× the week before (a skill with no installs the week before is new).
const WEEK_MIN_INSTALLS = 300;
const RISE_RATIO = 1.5;

const ROW = /\{"source":"([^"]+)","skillId":"([^"]+)","name":"[^"]*","installs":(\d+)([^{}]*)\}/g;

export interface SkillRow {
  source: string;
  skillId: string;
  installs: number;
  installsYesterday?: number;
  change?: number;
  weekly?: number[];
  official: boolean;
}

export type SkillsPage = "trending" | "hot" | "all";

export function pageKind(url: string): SkillsPage {
  const path = new URL(url).pathname.replace(/\/+$/, "");
  if (path === "/trending") return "trending";
  if (path === "/hot") return "hot";
  return "all";
}

export function parseRows(html: string): SkillRow[] {
  const plain = html.replace(/\\"/g, '"');
  const rows: SkillRow[] = [];
  for (const m of plain.matchAll(ROW)) {
    const [, source, skillId, n, rest] = m;
    if (!/^[\w.-]+(?:\/[\w.-]+)?$/.test(source)) continue;
    const weekly = /"weeklyInstalls":\[([\d,]*)\]/.exec(rest)?.[1];
    const yesterday = /"installsYesterday":(\d+)/.exec(rest)?.[1];
    const change = /"change":(-?\d+)/.exec(rest)?.[1];
    rows.push({
      source,
      skillId,
      installs: Number(n),
      ...(yesterday !== undefined ? { installsYesterday: Number(yesterday) } : {}),
      ...(change !== undefined ? { change: Number(change) } : {}),
      ...(weekly !== undefined ? { weekly: weekly ? weekly.split(",").map(Number) : [] } : {}),
      official: /"isOfficial":true/.test(rest),
    });
  }
  return rows;
}

/** Repos whose listed skills are mostly clones (the same skillId under MIN_CLONE_OWNERS+ owners). */
export function cloneSources(rows: SkillRow[]): Set<string> {
  const ownersOf = new Map<string, Set<string>>();
  const skillsOf = new Map<string, Set<string>>();
  for (const r of rows) {
    ownersOf.set(r.skillId, (ownersOf.get(r.skillId) ?? new Set<string>()).add(r.source));
    skillsOf.set(r.source, (skillsOf.get(r.source) ?? new Set<string>()).add(r.skillId));
  }
  const out = new Set<string>();
  for (const [source, ids] of skillsOf) {
    const cloned = [...ids].filter((id) => (ownersOf.get(id)?.size ?? 0) >= MIN_CLONE_OWNERS).length;
    if (cloned * 2 >= ids.size) out.add(source);
  }
  return out;
}

/** The headline counter of a row on its page (what the site ranks by). */
function rowValue(r: SkillRow, kind: SkillsPage): number {
  return kind === "all" ? (r.weekly?.at(-1) ?? 0) : r.installs;
}

/** All-time rows only count when rising this week (see WEEK_MIN_INSTALLS / RISE_RATIO). */
export function risingThisWeek(r: SkillRow): boolean {
  const w = r.weekly ?? [];
  const last = w.at(-1) ?? 0;
  const prev = w.length >= 2 ? w[w.length - 2] : 0;
  return last >= WEEK_MIN_INSTALLS && last >= prev * RISE_RATIO;
}

export function installCommand(source: string, skillId: string): string | null {
  return source.includes("/") ? `npx skills add https://github.com/${source} --skill ${skillId}` : null;
}

export function parseSkillsSh(html: string, pageUrl = "https://www.skills.sh/trending"): RawItem[] {
  const kind = pageKind(pageUrl);
  const all = parseRows(html);
  const clones = cloneSources(all);
  const keep = all.filter((r) => {
    if (clones.has(r.source)) return false;
    if (kind === "hot") return r.installs >= HOT_MIN_INSTALLS_1H;
    if (kind === "all") return risingThisWeek(r);
    return true;
  });
  const bySource = new Map<string, SkillRow[]>();
  for (const r of keep) bySource.set(r.source, [...(bySource.get(r.source) ?? []), r]);
  const origin = new URL(pageUrl).origin;
  const label = kind === "trending" ? "trending (24h)" : kind === "hot" ? "hot (last hour)" : "all-time list, rising this week";
  const out: RawItem[] = [];
  for (const [source, rows] of bySource) {
    const top = [...rows].sort((a, b) => rowValue(b, kind) - rowValue(a, kind));
    const best = top[0];
    const link = source.includes("/") ? `https://github.com/${source}` : `https://${source}`;
    const metrics: Metrics =
      kind === "trending"
        ? { installs_24h: best.installs }
        : kind === "hot"
          ? { installs_1h: best.installs }
          : { installs_week: best.weekly?.at(-1) ?? 0, installs_prev_week: best.weekly?.at(-2) ?? 0, installs_total: best.installs };
    const describe = (r: SkillRow) =>
      kind === "trending"
        ? `${r.skillId} (${r.installs} installs in 24h)`
        : kind === "hot"
          ? `${r.skillId} (${r.installs} installs in the last hour, ${r.installsYesterday ?? 0} in the same hour yesterday)`
          : `${r.skillId} (${r.weekly?.at(-1) ?? 0} installs this week, ${r.weekly?.at(-2) ?? 0} the week before, ${r.installs} all time)`;
    const official = rows.some((r) => r.official);
    out.push({
      // One URL per page kind: the same skill on /trending and on /hot are two sightings with their own counters.
      url: `${origin}/${source}/${best.skillId}${kind === "trending" ? "" : `?list=${kind}`}`,
      title: `${source.split("/").pop()} — skill «${best.skillId}» on skills.sh ${label}`,
      text: `Agent skill(s) from ${source} on skills.sh ${label}${official ? " (skills.sh marks it official)" : ""}: ${top.slice(0, 8).map(describe).join(", ")}.`,
      author: source.includes("/") ? source.split("/")[0] : undefined,
      link,
      links: [link],
      createdAt: null,
      metrics,
      official,
      installCommands: top.slice(0, 3).map((r) => installCommand(source, r.skillId)).filter((c): c is string => !!c),
    });
  }
  const value = (i: RawItem) => i.metrics.installs_24h ?? i.metrics.installs_1h ?? i.metrics.installs_week ?? 0;
  return out.sort((a, b) => value(b) - value(a));
}

export const skillsShCollector: Collector = {
  async collect(source) {
    const { text } = await fetchText(source.url, { headers: { Accept: "text/html" } });
    if (!parseRows(text).length) throw new Error("skills.sh: no skills found in the page (layout changed?)");
    return parseSkillsSh(text, source.url).slice(0, TOP_N);
  },
};
