import { existsSync } from "node:fs";
import { z } from "zod";

// All runtime settings come from the environment (.env locally, secrets/vars in Actions).
if (existsSync(".env")) process.loadEnvFile(".env");

const bool = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === "" ? undefined : /^(1|true|yes)$/i.test(v.trim())));
const int = (def: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === "" ? def : Number.parseInt(v, 10)))
    .pipe(z.number().int());
const num = (def: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === "" ? def : Number.parseFloat(v)))
    .pipe(z.number().nonnegative());
const str = (def = "") =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === "" ? def : v.trim()));

const schema = z.object({
  CHANNEL_NAME: str("Скилл-радар"),
  DATABASE_PATH: str("data/radar.db"),
  SOURCES_FILE: str("config/sources.yaml"),
  PROMPT_FILE: str("prompts/system.md"),
  REFERENCE_FILE: str("prompts/reference.md"),
  ANCHORS_FILE: str("prompts/anchors.md"),

  // --- LLM (same scheme as russia-nato-monitor: free Gemini chain + optional capped paid editor key)
  GEMINI_API_KEY: str(),
  LLM_MODELS: str("gemini-flash-lite-latest,gemini-3.5-flash-lite,gemini-2.5-flash-lite,gemma-4-31b-it"),
  LLM_EDITOR_MODELS: str("gemini-flash-latest,gemini-3.5-flash,gemini-flash-lite-latest,gemma-4-31b-it"),
  EMBED_MODEL: str("gemini-embedding-001"),
  GEMINI_PAID_API_KEY: str(),
  PAID_EDITOR_MODEL: str("gemini-3.8-flash"),
  PAID_DAILY_BUDGET_EUR: num(0.24),
  PAID_PRICE_IN_PER_M: num(0.75),
  PAID_PRICE_OUT_PER_M: num(3.75),
  LLM_MIN_INTERVAL_MS: int(4500),
  LLM_MAX_CALLS_PER_RUN: int(25),
  LLM_MAX_CALLS_PER_DAY: int(400),
  // A model that has not answered in this time is dropped for the rest of the run (next one in the chain is used).
  LLM_TIMEOUT_MS: int(60_000),

  // --- Collection
  // GitHub token raises the search/API limits (Actions passes its own GITHUB_TOKEN automatically).
  GITHUB_TOKEN: str(),
  // A repo younger than this many days is "young" for the GitHub search collector. Skill repos are small:
  // on 2026-11-29 topic:claude-skills had 39 repos ≥10★ created in the last 14 days, 21 of them ≥30★.
  GITHUB_YOUNG_DAYS: int(21),
  GITHUB_MIN_STARS: int(20),
  // How many already-tracked repos get a fresh star count per run (needed for 24h/72h deltas).
  GITHUB_REFRESH_PER_RUN: int(60),
  // READMEs of candidate repos (what the skill does, install commands, supported agents), re-read at most this often.
  README_MAX_AGE_HOURS: int(48),
  README_PER_RUN: int(30),
  ITEM_WINDOW_HOURS: int(72),

  // --- Selection (code-side thresholds from the prompt)
  MAX_SCAN_CANDIDATES: int(30),
  // A project is rescanned at most this often unless its metrics grew ≥ RESCAN_GROWTH×.
  RESCAN_HOURS: int(6),
  RESCAN_GROWTH: num(1.5),
  // Owner's start values (2026-11-29): post at ≥ 6, up to 12 posts a day. First guesses — recalibrate from real data.
  POST_THRESHOLD: int(6),
  // A post also needs independent reach: at least this many platforms (skills.sh and catalogues do not count —
  // a listing is not a discussion), OR measured star growth of at least POST_MIN_STARS_24H.
  POST_MIN_PLATFORMS: int(2),
  POST_MIN_STARS_24H: int(100),
  // The channel is about NEW skills: a repo older than this gets its own post only for a big update
  // (angle big_update). Owner's decision after the first run (2026-11-29: obra/superpowers, a year old, got a post).
  OLD_SKILL_DAYS: int(60),
  EARLY_POST_THRESHOLD: int(5),
  DIGEST_THRESHOLD: int(4),
  // "Anomalous velocity" (verified from collected metrics) that lets a 5/early-signal skill get its own post.
  ANOMALY_STARS_24H: int(300),
  ANOMALY_HN_POINTS_24H: int(100),
  ANOMALY_REDDIT_24H: int(200),
  ANOMALY_HF_LIKES_24H: int(100),
  // Gamed installs: a skills.sh listing with at least this many installs (24h trending or latest week) while its
  // repo has fewer than SUSPECT_MAX_STARS stars is forced to needs_check (never posted).
  SUSPECT_INSTALLS: int(1000),
  SUSPECT_MAX_STARS: int(10),
  // A repeat post needs ≥ this growth of the main metric since the previous post (or a non-metric news + cooldown).
  UPDATE_GROWTH: num(3),
  UPDATE_COOLDOWN_HOURS: int(48),
  MAX_POSTS_PER_RUN: int(2),
  MAX_POSTS_PER_DAY: int(12),
  // Minimum pause between two posts (0 = off); with it, a run queues at most one post. Runs come every 30 min.
  MIN_POST_GAP_MINUTES: int(55),
  POST_MAX_CHARS: int(1800),
  DIGEST_MAX_CHARS: int(3600),
  DIGEST_MIN_ITEMS: int(3),
  DIGEST_MAX_ITEMS: int(10),
  DIGEST_HOUR_LOCAL: int(21),
  // A digest missed in the evening (failed checks, no run before midnight) is still sent until this hour.
  DIGEST_CATCHUP_HOUR: int(4),
  // Weekly top (best skills of the last 7 days), queued right after the daily digest on WEEKLY_WEEKDAY (0 = Sunday).
  WEEKLY_DIGEST: bool.transform((v) => v ?? true),
  WEEKLY_WEEKDAY: int(0).pipe(z.number().min(0).max(6)),
  WEEKLY_MIN_ITEMS: int(5),
  WEEKLY_MAX_ITEMS: int(10),
  TIMEZONE: str("Europe/Helsinki"),

  // --- Telegram (auto-posting: everything that passes the checks goes straight to the channel)
  DRY_RUN: bool.transform((v) => v ?? true),
  TELEGRAM_BOT_TOKEN: str(),
  TELEGRAM_CHANNEL_ID: str(),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).optional().default("info"),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration: ${issues}`);
  }
  return parsed.data;
}

export const config = loadConfig();
