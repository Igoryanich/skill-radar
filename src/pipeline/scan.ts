import { z } from "zod";
import type { Config } from "../config.ts";
import type { Db } from "../db.ts";
import type { Llm } from "../llm.ts";
import { log } from "../log.ts";
import { projectHeadline } from "../metrics.ts";
import { systemPrompt } from "../prompt.ts";
import { refreshReadmes } from "../readme.ts";
import { nowIso } from "../util.ts";
import { buildCandidates, type ProjectInput, type SkillFacts, suspectInstalls, type Velocity } from "./candidates.ts";

export const SCAN_VERSION = 3;
// Oldest scan version whose verdicts follow the current channel concept (the weekly digest looks back 7 days,
// so it must not drop a week of verdicts every time the prompt version is bumped).
export const CONCEPT_VERSION = 1;

const STAGES = ["ранний сигнал", "взлетает", "мейнстрим"] as const;
export type Stage = (typeof STAGES)[number];

const stage = z.string().transform((s, ctx) => {
  const t = s.toLowerCase().replace(/ё/g, "е").trim();
  if (/ранн|early/.test(t)) return "ранний сигнал" as Stage;
  if (/взлет|rising|takeoff/.test(t)) return "взлетает" as Stage;
  if (/мейнстрим|mainstream/.test(t)) return "мейнстрим" as Stage;
  ctx.addIssue({ code: "custom", message: `stage must be one of: ${STAGES.join(" | ")}` });
  return z.NEVER;
});

// Owner's categories (2026-11-29); each becomes the post hashtag. `other` = not a skill at all (always skipped).
export const CATEGORIES = ["video_media", "design", "dev", "research", "productivity", "automation", "mcp", "pack", "other"] as const;
export type Category = (typeof CATEGORIES)[number];

const ANGLES = ["new_skill", "growing", "big_update", "news"] as const;
type Angle = (typeof ANGLES)[number];

const enumOf = <T extends string>(values: readonly T[], field: string) =>
  z.string().transform((s, ctx) => {
    const t = s.toLowerCase().trim().replace(/[\s-]+/g, "_");
    if ((values as readonly string[]).includes(t)) return t as T;
    ctx.addIssue({ code: "custom", message: `${field} must be one of: ${values.join(" | ")}` });
    return z.NEVER;
  });

const evidence = z.object({
  source: z.string().catch(""),
  url: z.string().catch(""),
  metric: z.coerce.string().catch(""),
  metric_from_input: z.boolean().catch(false),
});

export const candidateSchema = z.object({
  project_keys: z.array(z.string()).min(1),
  name: z.string().min(1),
  url: z.string().catch(""),
  author: z.string().nullable().catch("").transform((s) => s ?? ""),
  // Required: it becomes the post hashtag, so a wrong value is a schema error (one repair retry), not a silent default.
  category: enumOf(CATEGORIES, "category"),
  angle: enumOf(ANGLES, "angle"),
  // Required editorial fields: what the skill lets an agent do, and whether non-programmers can use it.
  what_it_does: z.string().min(1),
  for_non_programmers: z.boolean(),
  summary: z.string().catch(""),
  hype_score: z.coerce.number().transform((n) => Math.max(1, Math.min(10, Math.round(n)))),
  stage,
  evidence: z.array(evidence).catch([]),
  first_seen_at: z.string().nullable().catch("").transform((s) => s ?? ""),
  source_of_first_signal: z.string().nullable().catch("").transform((s) => s ?? ""),
  why_viral: z.string().catch(""),
  limitations: z.string().catch(""),
  risks: z.string().catch(""),
  is_update: z.boolean().catch(false),
  update_reason: z.string().nullable().catch("").transform((s) => s ?? ""),
  status: z.enum(["publish_post", "digest_only", "skip", "needs_check"]),
  skip_reason: z.string().nullable().catch("").transform((s) => s ?? ""),
});
export type Candidate = z.infer<typeof candidateSchema>;
/** What is stored in projects.scan: the verdict plus code-side facts. */
export type StoredScan = Candidate & { velocity?: Velocity; skill?: SkillFacts; version?: number };

const scanSchema = z.object({ candidates: z.array(candidateSchema) });

const BATCH = 12;

/** Ask the model to judge the current candidates; store its verdict on each project. */
export async function scan(db: Db, llm: Llm, cfg: Config, opts: Parameters<typeof buildCandidates>[2] = {}) {
  // READMEs first: what the skill does, which agents, install commands — the scan should see them.
  const readmes = await refreshReadmes(db, cfg, buildCandidates(db, cfg, opts).map((p) => p.project_key));
  const inputs = buildCandidates(db, cfg, opts);
  if (!inputs.length) return { candidates: 0, readmes };
  let judged = 0;
  let merged = 0;
  for (let i = 0; i < inputs.length; i += BATCH) {
    const batch = inputs.slice(i, i + BATCH);
    const scanId = Number(db.run("INSERT INTO scans(at, mode, input) VALUES(?, 'scan', ?)", nowIso(), JSON.stringify(batch)).lastInsertRowid);
    const res = await llm.json({
      system: systemPrompt(cfg, "scan"),
      user: `INPUT_ITEMS (${batch.length} проектов):\n${JSON.stringify(batch)}`,
      schema: scanSchema,
      tier: "editor",
      maxTokens: 16000,
      temperature: 0.2,
    });
    db.run("UPDATE scans SET output = ? WHERE id = ?", JSON.stringify(res), scanId);
    const r = applyScan(db, batch, res.candidates, cfg);
    judged += r.judged;
    merged += r.merged;
  }
  return { candidates: inputs.length, judged, merged, readmes };
}

/** Pick the key that best represents a merged project: a repo beats a Space beats a site beats a PH page. */
export function primaryKey(keys: string[]): string {
  const rank = (k: string) => (k.startsWith("gh:") ? 0 : k.startsWith("hf:") ? 1 : k.startsWith("web:") ? 2 : 3);
  return [...keys].sort((a, b) => rank(a) - rank(b))[0];
}

/** Channel concept, enforced in code: only skills (and plugins / MCP servers), never news around them. */
export function conceptSkip(c: Pick<Candidate, "category" | "angle">): string | null {
  if (c.category === "other") return "не скилл, не плагин и не MCP-сервер — не тема канала";
  if (c.angle === "news") return "новость вокруг скилла, а не сам скилл — не тема канала";
  return null;
}

export function mergeVelocity(vs: Velocity[]): Velocity {
  return vs.reduce((a, v) => ({
    stars_24h: Math.max(a.stars_24h, v.stars_24h),
    stars_week: Math.max(a.stars_week, v.stars_week),
    hn_points: Math.max(a.hn_points, v.hn_points),
    reddit_upvotes: Math.max(a.reddit_upvotes, v.reddit_upvotes),
    hf_likes_24h: Math.max(a.hf_likes_24h, v.hf_likes_24h),
    hf_trending: Math.max(a.hf_trending ?? 0, v.hf_trending ?? 0),
    installs_24h: Math.max(a.installs_24h, v.installs_24h),
    installs_week: Math.max(a.installs_week, v.installs_week),
    repo_stars: Math.max(a.repo_stars, v.repo_stars),
    platforms: Math.max(a.platforms, v.platforms),
    mentions: a.mentions + v.mentions,
    measured: a.measured || v.measured,
  }));
}

function mergeSkill(ss: SkillFacts[]): SkillFacts {
  const official = ss.find((s) => s.official);
  const ages = ss.map((s) => s.repo_age_days).filter((a): a is number => a !== undefined);
  return {
    ...(ages.length ? { repo_age_days: Math.max(...ages) } : {}),
    official: !!official,
    ...(official?.official_by ? { official_by: official.official_by } : {}),
    agents: [...new Set(ss.flatMap((s) => s.agents))],
    install_commands: [...new Set(ss.flatMap((s) => s.install_commands))].slice(0, 5),
    ...(ss.find((s) => s.readme_excerpt) ? { readme_excerpt: ss.find((s) => s.readme_excerpt)!.readme_excerpt } : {}),
  };
}

export function applyScan(db: Db, inputs: ProjectInput[], candidates: Candidate[], cfg: Config) {
  const known = new Map(inputs.map((p) => [p.project_key, p]));
  let judged = 0;
  let merged = 0;
  db.tx(() => {
    for (const raw of candidates) {
      const keys = [...new Set(raw.project_keys)].filter((k) => known.has(k));
      if (!keys.length) {
        log.warn("scan returned a candidate with no known project_key", { name: raw.name, keys: raw.project_keys });
        continue;
      }
      // A merged project is as fast as its fastest sighting.
      const velocity = mergeVelocity(keys.map((k) => known.get(k)!.velocity));
      const skill = mergeSkill(keys.map((k) => known.get(k)!.skill));
      let c: Candidate = raw;
      const off = conceptSkip(raw);
      if (off && c.status !== "skip") c = { ...c, status: "skip", skip_reason: off };
      // Gamed installs: never posted, whatever the model says (a human can look at it in the report).
      if (suspectInstalls(velocity, cfg) && (c.status === "publish_post" || c.status === "digest_only"))
        c = { ...c, status: "needs_check", skip_reason: `много установок на skills.sh при ${velocity.repo_stars} звёздах — похоже на накрутку` };
      const primary = primaryKey(keys);
      for (const k of keys) {
        if (k === primary) continue;
        db.run("UPDATE projects SET merged_into = ? WHERE key = ?", primary, k);
        db.run("UPDATE items SET project_key = ? WHERE project_key = ?", primary, k);
        merged++;
      }
      const stored: StoredScan = { ...c, velocity, skill, version: SCAN_VERSION };
      db.run(
        `UPDATE projects SET name = ?, scan = ?, hype_score = ?, stage = ?, status = ?, last_scan_at = ?, last_scan_metrics = ? WHERE key = ?`,
        c.name.slice(0, 120), JSON.stringify(stored), c.hype_score, c.stage, c.status, nowIso(),
        JSON.stringify(projectHeadline(db, primary)), primary,
      );
      judged++;
    }
  });
  return { judged, merged };
}
