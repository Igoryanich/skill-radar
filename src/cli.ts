import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseOldRedditListing } from "./collectors/inbox.ts";
import { config } from "./config.ts";
import { runCycle } from "./cycle.ts";
import { Db } from "./db.ts";
import { Llm } from "./llm.ts";
import { log } from "./log.ts";
import { buildCandidates } from "./pipeline/candidates.ts";
import { collectAll, refreshTrackedRepos } from "./pipeline/collect.ts";
import { maybeDigest, maybeWeekly, spacesOverview } from "./pipeline/digest.ts";
import { queuePosts } from "./pipeline/editorial.ts";
import { drain } from "./pipeline/publish.ts";
import { scan } from "./pipeline/scan.ts";
import { systemPrompt } from "./prompt.ts";
import { loadSeeds, syncSeeds } from "./sources.ts";
import { Telegram } from "./telegram.ts";

const HELP = `Usage: node src/cli.ts <command>
  cycle               full cycle (what Actions runs every 30 min)
  collect [keys...]   fetch sources (optionally only the given source keys)
  candidates [n]      print what the next scan would see (top n projects with measured velocity)
  scan                run the AI scan on current candidates
  posts-queue         choose and write this run's posts
  digest              build today's digest now (ignores the hour)
  weekly              build the weekly digest (top of the last 7 days) now
  spaces              judge trending Hugging Face MCP Spaces and queue the "Spaces for your agent" overview
  publish             deliver pending publications
  posts [n]           print the latest n generated texts
  projects [n]        print the latest scan verdicts
  prompt [mode]       print the filled system prompt (scan | single_post | daily_digest | weekly_digest)
  sources             source health table
  tg-check            does the bot see the channel, may it post and pin (read-only, posts nothing)
  inbox-reddit <file> saved old.reddit listing (Ctrl+S, HTML only) → inbox/<today>-reddit.json (merged)`;

const [cmd = "help", ...args] = process.argv.slice(2);

const db = new Db(config.DATABASE_PATH);
syncSeeds(db, loadSeeds(config.SOURCES_FILE));
const llm = new Llm(db, config);
const tg = () => (config.TELEGRAM_BOT_TOKEN ? new Telegram(config.TELEGRAM_BOT_TOKEN) : null);

try {
  switch (cmd) {
    case "cycle":
      console.log(JSON.stringify(await runCycle(db, config), null, 1));
      break;
    case "collect":
      console.log(await collectAll(db, config, args), await refreshTrackedRepos(db, config));
      break;
    case "candidates":
      console.log(JSON.stringify(buildCandidates(db, config).slice(0, Number(args[0] ?? 10)), null, 1));
      break;
    case "scan":
      console.log(await scan(db, llm, config));
      break;
    case "posts-queue":
      console.log(await queuePosts(db, llm, config));
      break;
    case "digest":
      console.log(await maybeDigest(db, llm, config, true));
      break;
    case "spaces":
      console.log(await spacesOverview(db, llm, config));
      break;
    case "weekly":
      console.log(await maybeWeekly(db, llm, config, true));
      break;
    case "publish":
      console.log(await drain(db, config, tg()));
      break;
    case "posts": {
      const rows = db.all<{ id: number; status: string; kind: string; channel: string; text: string }>(
        "SELECT id, status, kind, channel, text FROM publications ORDER BY id DESC LIMIT ?",
        Number(args[0] ?? 10),
      );
      for (const r of rows.reverse()) console.log(`\n──── #${r.id} [${r.kind} · ${r.status} · ${r.channel}] ────\n${r.text}`);
      break;
    }
    case "projects":
      console.table(
        db.all(
          `SELECT key, name, hype_score AS hype, stage, status, post_count AS posts, substr(last_scan_at, 1, 16) AS scanned
           FROM projects WHERE last_scan_at IS NOT NULL AND merged_into IS NULL ORDER BY last_scan_at DESC, hype_score DESC LIMIT ?`,
          Number(args[0] ?? 30),
        ),
      );
      break;
    case "prompt":
      console.log(systemPrompt(config, (args[0] as "scan") ?? "scan"));
      break;
    case "inbox-reddit": {
      if (!args[0]) throw new Error("usage: inbox-reddit <saved-page.html>");
      const items = parseOldRedditListing(readFileSync(args[0], "utf8"));
      const file = `inbox/${new Date().toISOString().slice(0, 10)}-reddit.json`;
      const prev = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { items: typeof items }).items : [];
      const byUrl = new Map([...prev, ...items].map((i) => [i.url, i]));
      mkdirSync("inbox", { recursive: true });
      writeFileSync(file, `${JSON.stringify({ source: "reddit", collected_at: new Date().toISOString(), items: [...byUrl.values()] }, null, 1)}\n`);
      console.log(`${items.length} on-topic posts → ${file} (${byUrl.size} in the file)`);
      for (const i of items) console.log(`  ${String(i.upvotes).padStart(5)}↑ ${String(i.comments).padStart(4)}💬 r/${i.subreddit} ${i.title.slice(0, 90)}${i.links?.[0] ? ` → ${i.links[0]}` : ""}`);
      break;
    }
    case "tg-check": {
      const t = tg();
      console.log(t ? await t.check(config.TELEGRAM_CHANNEL_ID) : { ok: false, problems: ["TELEGRAM_BOT_TOKEN is empty"] });
      break;
    }
    case "sources":
      console.table(db.all("SELECT key, kind, enabled, total_items AS items, consecutive_failures AS fails, substr(last_error, 1, 60) AS error FROM sources ORDER BY id"));
      break;
    default:
      console.log(HELP);
  }
} catch (e) {
  log.error("command failed", { cmd, err: e instanceof Error ? e.stack : String(e) });
  process.exitCode = 1;
} finally {
  db.close();
}
