# CLAUDE.md — contract for AI coding sessions

Autonomous Russian-language Telegram channel «Скилл-радар» about new and fast-rising **AI agent skills** (SKILL.md
skills, skill packs, Claude Code / Codex / Gemini CLI plugins, MCP servers) — and nothing else. Forked from
`vibe-radar` on 2026-11-29 (same stack and conventions; sister projects `osint-radar`, `russia-nato-monitor`).
Owner is a non-developer; optimise for correctness, traceability, €0 running cost and being understandable by one
person. Product docs: `README.md` (Russian); editorial rules: `prompts/system.md`.

## Stack and conventions

- Node 24, TypeScript run **directly** by Node (type stripping) — no build step. Only erasable syntax:
  no `enum`, no constructor parameter properties, no namespaces. Relative imports end in `.ts`.
- SQLite via `node:sqlite` (`src/db.ts`). Migrations are an append-only array; never edit an existing one.
- Gemini over REST (`src/llm.ts`, osint-radar's version: per-model timeout + fallback): model chain with fallback on
  quota, per-run / per-day caps in `llm_usage`. Every LLM output is zod-validated; required editorial fields
  (`category`, `angle`, `what_it_does`, `for_non_programmers`, `status`) never get a silent `.catch()` default.
- Config only through `src/config.ts`. Logs are NDJSON; the logger redacts bot tokens.
- On Windows, write files with the editor tools, not Python/sed in Git Bash (CRLF and backslash escapes get mangled).

## Pipeline (src/cycle.ts)

collect (`pipeline/collect.ts`, `collectors/*`) → refresh tracked repos → `scan.ts` (first `readme.ts` fetches
READMEs of candidates, then `candidates.ts` groups sightings per project with deltas from `snapshots`, then the model
judges) → `editorial.ts` (code thresholds, write, check, queue) → `digest.ts` (daily after DIGEST_HOUR_LOCAL; weekly
top on WEEKLY_WEEKDAY = Sunday) → `publish.ts` (Telegram queue) → prune.

Differences from vibe-radar:
- Topic filter `projects.looksOnTopic` (skills / plugins / MCP, deliberately not "AI" in general).
- Platforms `skills` (skills.sh) and `catalog` (claudemarketplaces, awesome-list diffs) are **context only** and do
  not count as independent platforms (`candidates.NOT_INDEPENDENT`) — listings are not discussion, counters are gamed.
- `collectors/skills.ts` reads three skills.sh pages (trending 24h / hot 1h / all-time with weeklyInstalls and
  isOfficial), drops clone farms, and passes the site's install command `npx skills add https://github.com/<repo>
  --skill <id>` as collected data. `collectors/catalog.ts`: claudemarketplaces API, skillsmp official API v1
  (`/api/v1/skills/search`, anonymous, `q` required — its internal `/api/skills` refuses Node with 403), awesome-list
  README diff (`github_list`, baseline on first run, state in kv `collector:<key>`).
- Hugging Face (owner, 2026-12-11): trending Spaces tagged `mcp-server` (kind huggingface; `social.dropExcluded`
  drops NSFW / face-swap), new folders of `huggingface/skills` (`github_list` with `config.dirs`, `catalog.diffDirs`),
  community posts (kind `hf_posts`, 10 per page, `p=` paging), HF blog RSS. Posts/blog are keyword-filtered.
- Every cycle runs a read-only Telegram check (`Telegram.check`: getMe/getChat/getChatMember, also in DRY_RUN);
  a failure is logged as `telegram check failed` and shown in `runs.stats.telegram`. CLI: `node src/cli.ts tg-check`.
- `items.extra` = `{official, install}` from catalogues; `readmes` table = excerpt, install commands found verbatim
  in README code, agents named. Both feed `ProjectInput.skill` (`SkillFacts`).
- Big-company skills are **in scope** (unlike vibe-radar) but flagged: `projects.OFFICIAL_OWNERS` or the catalogue's
  flag → `skill.official`, and the post must contain «официальн».

## Editorial invariants (do not weaken without the owner's say)

- Velocity comes only from measured counters (`metrics.ts`); never extrapolated. skills.sh installs are context.
- No figure in a published text that is not in collected data (±5%) — `textcheck.unknownFigures`.
- No link that collectors did not see — `editorial.allowedLinks`; bare domains are checked too.
- No command that collectors did not see: every `<code>`/`<pre>` must equal an entry of `skill.install_commands`
  (`textcheck.unknownCommands`). Official skill without «официальный» → rejected.
- Post thresholds in code (`postDecision`): score ≥ POST_THRESHOLD (6) **and** independent reach (≥ POST_MIN_PLATFORMS
  platforms, or measured stars_24h ≥ POST_MIN_STARS_24H); or an early signal ≥ EARLY_POST_THRESHOLD (5) with anomalous
  measured speed. New skills first (owner, after the first run): a repo older than OLD_SKILL_DAYS (60,
  `skill.repo_age_days`) gets its own post only with `angle: big_update`. `skip`/`needs_check` never post. Repeat = ≥ UPDATE_GROWTH (3×) or a big update after the cooldown,
  as a reply to the original post.
- Gamed installs (`candidates.suspectInstalls`: installs ≥ SUSPECT_INSTALLS with repo stars < SUSPECT_MAX_STARS) are
  forced to `needs_check` in `applyScan`. Scam is never posted.
- Concept in code (`scan.conceptSkip`): `category: other` (not a skill) and `angle: news` are always skipped.
- Owner's start values (2026-11-29): post ≥ 6, ≤ 12 posts/day, digest 21:00 Helsinki, weekly top on Sundays,
  first day `DRY_RUN=true`. The prompt reads thresholds from config (`{{POST_THRESHOLD}}`, `{{MAX_POSTS_PER_DAY}}`…).
- Telegram delivery: `sending` is committed before the request; ambiguous outcomes become `uncertain`, never auto-retried.

## Scheduling and state

`radar.yml`: each run starts the next ~30 min after its own start (GitHub's cron alone fired only every ~5 h for the
sister repos); the cron restarts a broken chain; concurrency group = one writer. State: `data/radar.db` restored from
the `state` branch and force-pushed back as a single commit (`scripts/save-state.sh`). The repo must stay public.

## Commands

| Command | What |
|---|---|
| `npm run cycle` | one full cycle (what Actions runs every 30 min) |
| `node src/cli.ts collect [key…]` | collect all or some sources (+ repo refresh) |
| `node src/cli.ts sources` | per-source items / failures |
| `node src/cli.ts candidates [n]` | what the next scan would see (incl. `skill` facts) |
| `node src/cli.ts projects` | latest verdicts |
| `npm run posts -- 10` | latest generated texts |
| `node src/cli.ts prompt scan` | the filled system prompt |
| `node scripts/sql.ts "SELECT …"` | read-only ad-hoc query (`DATABASE_PATH=data/radar.db`) |
| `npm run check` | typecheck + tests — must pass before a commit |

## When you change things

- Prompt changes: bump `SCAN_VERSION` in `pipeline/scan.ts` and look at real output (`scan`, `posts-queue`, `posts`).
  Bumping makes `buildCandidates` redo older verdicts at once.
- New source: verify the URL live first, add to `config/sources.yaml`, check with `node src/cli.ts collect <key>` +
  `sources`. Node's fetch may be refused where curl is not (skillsmp: bot protection) — test from code, and do not
  try to get around bot protection.
- Reddit: the automatic source is disabled (anonymous access answers 404 from Actions since 2026-11-17, all sister
  projects; reddit.com is also blocked for the agent browsers — do not work around it with mirrors or proxies).
  Instead the owner saves the old.reddit listing (Ctrl+S) once a day; `node src/cli.ts inbox-reddit <file>` keeps
  on-topic posts (`inbox.parseOldRedditListing`) in `inbox/<date>-reddit.json`, committed to main; source
  `inbox-reddit` (`collectors/inbox.ts`) reads the last 3 days of files every run. Snapshot counters only.
- Thresholds (`POST_*`, `ANOMALY_*`, `SUSPECT_*`, `preScore` divisors, skills.sh `HOT_MIN_INSTALLS_1H` /
  `WEEK_MIN_INSTALLS`) are first guesses from one day of observation (2026-11-29); recalibrate from a week of real
  verdicts, not from intuition.
- Generic repo names ("skills", "agent-skills") must never match mentions by name (`projects.GENERIC_NAME`): on the
  first live run they attached every post that said "skills" to all such repos.
