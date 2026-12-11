import { z } from "zod";
import { fetchText } from "../http.ts";
import { parseDate } from "../util.ts";
import type { Collector, CollectorState, RawItem } from "./types.ts";

// ── Skill / plugin directories other than skills.sh (platform "catalog", context only) ────────────────────────
// A listing links to the repo, so the repo becomes a project and its stars are measured by refresh as usual.
// Catalogue counters are not trusted as velocity: claudemarketplaces / skillsmp show the repo's star count,
// which star farms inflate (morluto/rea: 477 000 stars two weeks after creation, Nov 2026).

const ghRepo = (u: string) => /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)/.exec(u);

// claudemarketplaces.com/api/marketplaces (checked 2026-11-29): one JSON array, ~2 800 Claude Code plugin
// marketplaces (repos with .claude-plugin/marketplace.json), each with discoveredAt and the repo's stars.
// News = recently discovered; most-starred first.
const cmSchema = z.array(
  z.object({
    repo: z.string(),
    description: z.string().nullable().optional(),
    categories: z.array(z.string()).optional(),
    createdAt: z.string().optional(),
    discoveredAt: z.string().optional(),
    pluginCount: z.number().optional(),
    stars: z.number().optional(),
  }),
);

export function parseClaudeMarketplaces(jsonText: string, opts: { days: number; top: number }, now = Date.now()): RawItem[] {
  const since = now - opts.days * 86400_000;
  return cmSchema
    .parse(JSON.parse(jsonText))
    .filter((m) => /^[\w.-]+\/[\w.-]+$/.test(m.repo) && Date.parse(m.discoveredAt ?? m.createdAt ?? "") >= since)
    .sort((a, b) => (b.stars ?? 0) - (a.stars ?? 0))
    .slice(0, opts.top)
    .map((m) => {
      const link = `https://github.com/${m.repo}`;
      return {
        url: `https://claudemarketplaces.com/plugins/${m.repo}`,
        title: `${m.repo} — new Claude Code plugin marketplace on claudemarketplaces.com`,
        text: [
          m.description ?? "",
          `${m.pluginCount ?? 1} plugin(s)`,
          m.categories?.length ? `Categories: ${m.categories.join(", ")}` : "",
        ].filter(Boolean).join(" · "),
        author: m.repo.split("/")[0],
        link,
        links: [link],
        createdAt: parseDate(m.discoveredAt ?? m.createdAt),
        metrics: {},
        installCommands: [`/plugin marketplace add ${m.repo}`],
      };
    });
}

// skillsmp.com official API (docs: skillsmp.com/en/docs/api, checked 2026-11-29):
// /api/v1/skills/search?q=<word>&sortBy=recent&limit=50 — anonymous access allowed (an API key only raises
// limits), `q` is required, limit ≤ 50. Answer: {"success":true,"data":{"skills":[…],"pagination":…}}.
// (The site's internal /api/skills is behind bot protection that refuses Node's client — not used.)
const smpSkills = z.array(
  z.object({
    name: z.string(),
    author: z.string().optional(),
    description: z.string().nullable().optional(),
    githubUrl: z.string(),
    stars: z.number().optional(),
    updatedAt: z.number().optional(),
  }),
);
const smpSchema = z.union([
  z.object({ data: z.object({ skills: smpSkills }) }).transform((x) => x.data.skills),
  z.object({ skills: smpSkills }).transform((x) => x.skills),
]);

export function parseSkillsMp(jsonText: string, opts: { minStars: number }): RawItem[] {
  // Several skills of one repo are listed separately (plugins/…/skills/x, .agents/skills/x): one item per repo.
  const seen = new Set<string>();
  return smpSchema.parse(JSON.parse(jsonText)).flatMap((s) => {
    const m = ghRepo(s.githubUrl);
    if (!m || (s.stars ?? 0) < opts.minStars) return [];
    const link = `https://github.com/${m[1]}/${m[2]}`;
    if (seen.has(link.toLowerCase())) return [];
    seen.add(link.toLowerCase());
    return [{
      url: `https://skillsmp.com/skills/${m[1]}/${m[2]}/${s.name}`,
      title: `${m[2]} — skill «${s.name}» on skillsmp.com (recently updated)`,
      text: [(s.description ?? "").slice(0, 600), s.updatedAt ? `Updated ${new Date(s.updatedAt * 1000).toISOString().slice(0, 10)}` : ""].filter(Boolean).join(" · "),
      author: s.author ?? m[1],
      link,
      links: [link, s.githubUrl],
      // updatedAt is not a creation date (and the "recent" list lags a few days), so it must not age the item out.
      createdAt: null,
      metrics: {},
    }];
  });
}

export const catalogCollector: Collector = {
  async collect(source) {
    const cfg = JSON.parse(source.config || "{}") as { format?: string; days?: number; top?: number; min_stars?: number };
    const { text } = await fetchText(source.url, { headers: { Accept: "application/json" }, timeoutMs: 45_000, maxBytes: 15_000_000 });
    if (cfg.format === "claudemarketplaces") return parseClaudeMarketplaces(text, { days: cfg.days ?? 3, top: cfg.top ?? 20 });
    if (cfg.format === "skillsmp") return parseSkillsMp(text, { minStars: cfg.min_stars ?? 20 });
    throw new Error(`catalog: unknown format ${cfg.format}`);
  },
};

// ── Awesome lists (anthropics/skills, VoltAgent/awesome-agent-skills…) ───────────────────────────────────────
// Their commit feeds carry only commit messages ("Add foo (#123)"), not the added repo, so the README itself is
// read and compared with the previous run: every GitHub repo link that appeared since then is a new listing.
// The first run only records the baseline (otherwise all ~400 links of a list would arrive at once).

const LIST_LINK = /https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/g;

export function repoLinks(markdown: string, self: string): string[] {
  const out = new Set<string>();
  for (const m of markdown.matchAll(LIST_LINK)) {
    const repo = `${m[1]}/${m[2].replace(/\.git$/, "")}`.toLowerCase();
    if (repo === self.toLowerCase() || /^(orgs|topics|sponsors|features|marketplace|apps)\//.test(repo)) continue;
    out.add(repo);
  }
  return [...out];
}

/** Lines of the list around a link: the list's own one-line description of the new entry. */
function lineFor(markdown: string, repo: string): string {
  const line = markdown.split("\n").find((l) => l.toLowerCase().includes(`github.com/${repo}`)) ?? "";
  return line.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_`#>|-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 400);
}

export function diffList(markdown: string, list: string, state: CollectorState): RawItem[] {
  const now = repoLinks(markdown, list);
  const prev = state.get();
  state.set(JSON.stringify(now));
  if (prev === undefined) return [];
  const before = new Set(JSON.parse(prev) as string[]);
  return now
    .filter((r) => !before.has(r))
    .slice(0, 30)
    .map((repo) => {
      const link = `https://github.com/${repo}`;
      return {
        // Its own URL per listing (the repo URL itself belongs to the repo's GitHub sighting).
        url: `https://github.com/${list}/blob/HEAD/README.md?added=${repo}`,
        title: `${repo} — newly added to ${list}`,
        text: lineFor(markdown, repo),
        author: repo.split("/")[0],
        link,
        links: [link],
        createdAt: new Date().toISOString(),
        metrics: {},
      };
    });
}

/**
 * Folders of a skills repo (huggingface/skills: skills/<name>, mcp-skills/<name>) compared with the previous run:
 * a new folder is a newly published skill. Each becomes a sighting of the repo itself (link = repo), so the repo's
 * project sees "new skill X" and the repo's own stars are measured as usual. First run = baseline.
 */
export function diffDirs(names: string[], repo: string, dir: string, state: CollectorState): RawItem[] {
  const now = [...new Set(names)].sort();
  const prev = state.get();
  state.set(JSON.stringify(now));
  if (prev === undefined) return [];
  const before = new Set(JSON.parse(prev) as string[]);
  const link = `https://github.com/${repo}`;
  return now
    .filter((n) => !before.has(n))
    .slice(0, 20)
    .map((name) => ({
      url: `https://github.com/${repo}/tree/HEAD/${dir}/${name}`,
      title: `${repo}: new skill «${name}» added to ${dir}/`,
      text: `A new folder ${dir}/${name} appeared in ${repo} (a repository of agent skills).`,
      author: repo.split("/")[0],
      link,
      links: [link],
      createdAt: new Date().toISOString(),
      metrics: {},
    }));
}

const dirListing = z.array(z.object({ name: z.string(), type: z.string() }));

export const githubListCollector: Collector = {
  async collect(source, cfg, state) {
    const m = ghRepo(source.url);
    if (!m) throw new Error("github_list: url must be https://github.com/owner/repo");
    const list = `${m[1]}/${m[2]}`;
    const conf = JSON.parse(source.config || "{}") as { branch?: string; dirs?: string[] };
    if (conf.dirs?.length) {
      // Folder mode (GitHub contents API, one request per folder).
      const out: RawItem[] = [];
      for (const dir of conf.dirs) {
        const { text } = await fetchText(`https://api.github.com/repos/${list}/contents/${dir}`, {
          headers: {
            Accept: "application/vnd.github+json",
            ...(cfg.GITHUB_TOKEN ? { Authorization: `Bearer ${cfg.GITHUB_TOKEN}` } : {}),
          },
        });
        const names = dirListing.parse(JSON.parse(text)).filter((e) => e.type === "dir").map((e) => e.name);
        out.push(...diffDirs(names, list, dir, scoped(state, dir)));
      }
      return out;
    }
    const { text } = await fetchText(`https://raw.githubusercontent.com/${list}/${conf.branch ?? "HEAD"}/README.md`);
    return diffList(text, list, state);
  },
};

/** One kv entry holds the baselines of several folders: {"skills": "[…]", "mcp-skills": "[…]"}. */
function scoped(state: CollectorState, key: string): CollectorState {
  const all = () => {
    try {
      return JSON.parse(state.get() ?? "{}") as Record<string, string>;
    } catch {
      return {};
    }
  };
  return {
    get: () => all()[key],
    set: (v) => state.set(JSON.stringify({ ...all(), [key]: v })),
  };
}
