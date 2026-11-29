import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import { json } from "./db.ts";
import { fetchText } from "./http.ts";
import { log } from "./log.ts";
import { hoursAgo, nowIso } from "./util.ts";

// A skill repo's README answers the questions every post must answer: what the skill does, which agents it is
// for and how to install it. Install commands are taken verbatim from the README (or from the catalogue page
// that showed them) — the model never writes one; textcheck rejects a <code> that is not in this data.

export interface Readme {
  excerpt: string;
  install: string[];
  agents: string[];
}

// Commands that install a skill, a plugin or an MCP server into an agent. Anything else in a code block
// (npm test, docker run, API keys…) is not an install command for the reader.
const INSTALL_RE = new RegExp(
  [
    "^npx\\s+(?:-y\\s+)?skills\\s+add\\s",
    "^/plugin\\s+(?:install|marketplace\\s+add)\\s",
    "^claude\\s+(?:mcp\\s+add|plugin\\s+(?:install|marketplace\\s+add))\\s",
    "^codex\\s+(?:mcp\\s+add|plugin\\s+(?:install|add))\\s",
    "^gemini\\s+extensions?\\s+install\\s",
    "^opencode\\s+(?:mcp|plugin)\\s+(?:add|install)\\s",
    "^git\\s+clone\\s+\\S+\\s+~?/?\\.?(?:claude|codex|cursor|gemini|agents|config/opencode)/(?:skills|plugins|commands|agents)",
    "^npx\\s+(?:-y\\s+)?[\\w@./-]*(?:skill|mcp|plugin)[\\w@./-]*(?:\\s+(?:install|add|init))?(?:\\s|$)",
    "^uvx\\s+[\\w.-]*mcp[\\w.-]*(?:\\s|$)",
  ].join("|"),
  "i",
);

const AGENTS: [string, RegExp][] = [
  ["Claude Code", /claude[\s-]?code/i],
  ["Claude Desktop", /claude[\s-]?desktop/i],
  ["Codex", /\bcodex\b/i],
  ["Cursor", /\bcursor\b/i],
  ["Gemini CLI", /gemini[\s-]?cli/i],
  ["OpenCode", /\bopen[\s-]?code\b/i],
  ["GitHub Copilot", /copilot/i],
  ["Windsurf", /\bwindsurf\b/i],
  ["Cline", /\bcline\b/i],
  ["Goose", /\bgoose\b/i],
  ["Amp", /\bampcode\b|\bamp\s+cli\b/i],
  ["Kiro", /\bkiro\b/i],
];

/** Install commands that appear verbatim in the README's code (fenced blocks or inline code). */
export function installCommands(md: string): string[] {
  const code: string[] = [];
  for (const m of md.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) code.push(...m[1].split("\n"));
  for (const m of md.matchAll(/`([^`\n]{6,200})`/g)) code.push(m[1]);
  const out = new Set<string>();
  for (const raw of code) {
    const line = raw.replace(/^\s*(?:\$|>|#)\s+/, "").replace(/\s+#\s.*$/, "").trim();
    // Placeholders ("<your-repo>") and chained shell are not something a reader can paste as is.
    if (line.length < 8 || line.length > 200 || /[<>|;]|&&/.test(line)) continue;
    if (INSTALL_RE.test(line)) out.add(line);
  }
  return [...out].slice(0, 5);
}

export function agentsNamed(md: string): string[] {
  return AGENTS.filter(([, re]) => re.test(md)).map(([name]) => name);
}

/** Plain-text opening of the README: no badges, images, HTML, tables or code. */
export function readmeExcerpt(md: string, max = 900): string {
  const text = md
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .split("\n")
    .map((l) => l.replace(/^[#>*\-\s|]+/, "").replace(/[*_`|]+/g, "").trim())
    .filter((l) => l.length > 2 && !/^[-:=\s]+$/.test(l))
    .join(" ");
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}

export function parseReadme(md: string): Readme {
  return { excerpt: readmeExcerpt(md), install: installCommands(md), agents: agentsNamed(md) };
}

export function readmeOf(db: Db, repo: string): Readme | null {
  const r = db.get<{ excerpt: string; install: string; agents: string }>("SELECT excerpt, install, agents FROM readmes WHERE repo = ?", repo.toLowerCase());
  return r ? { excerpt: r.excerpt, install: json<string[]>(r.install, []), agents: json<string[]>(r.agents, []) } : null;
}

/** Fetch READMEs of the given gh: projects that have none or a stale one (at most README_PER_RUN). */
export async function refreshReadmes(db: Db, cfg: Config, keys: string[]) {
  const stale = keys
    .filter((k) => k.startsWith("gh:"))
    .map((k) => k.slice(3))
    .filter((repo) => !db.get("SELECT 1 FROM readmes WHERE repo = ? AND fetched_at >= ?", repo, hoursAgo(cfg.README_MAX_AGE_HOURS)))
    .slice(0, cfg.README_PER_RUN);
  let fetched = 0;
  for (const repo of stale) {
    let md = "";
    try {
      md = (
        await fetchText(`https://api.github.com/repos/${repo}/readme`, {
          headers: {
            Accept: "application/vnd.github.raw",
            "X-GitHub-Api-Version": "2022-11-28",
            ...(cfg.GITHUB_TOKEN ? { Authorization: `Bearer ${cfg.GITHUB_TOKEN}` } : {}),
          },
          timeoutMs: 15_000,
        })
      ).text;
    } catch (e) {
      // No README (404) is remembered as empty, so it is not asked for again every run.
      log.debug("readme fetch failed", { repo, err: String(e) });
    }
    const r = parseReadme(md);
    db.run(
      `INSERT INTO readmes(repo, fetched_at, excerpt, install, agents) VALUES(?,?,?,?,?)
       ON CONFLICT(repo) DO UPDATE SET fetched_at = excluded.fetched_at, excerpt = excluded.excerpt, install = excluded.install, agents = excluded.agents`,
      repo, nowIso(), r.excerpt, JSON.stringify(r.install), JSON.stringify(r.agents),
    );
    fetched++;
  }
  return { requested: stale.length, fetched };
}
