import * as cheerio from "cheerio";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { looksOnTopic } from "../projects.ts";
import { parseDate } from "../util.ts";
import type { Collector, RawItem } from "./types.ts";

/**
 * A listing page of old.reddit.com saved by the owner (Ctrl+S, "HTML only") → inbox items.
 * Every post is a `div.thing` whose data-* attributes carry permalink, outbound url, score, comments, author,
 * subreddit and timestamp. Only on-topic posts are kept (skills / plugins / MCP keywords in title or flair,
 * or a link to a GitHub repo).
 */
const REDDIT_TOPIC = /\bskills?\b(?!\s+issue)|skill\.md|\bmcp\b|plugin|subagent|slash command|marketplace|agents\.md|claude\.md/i;

export function parseOldRedditListing(html: string): InboxFile["items"] {
  const $ = cheerio.load(html);
  const out: InboxFile["items"] = [];
  $("div.thing[data-type='link']").each((_, el) => {
    const a = (k: string) => $(el).attr(`data-${k}`) ?? "";
    if (a("promoted") === "true" || !a("permalink")) return;
    const title = $(el).find("a.title").first().text().replace(/\s+/g, " ").trim();
    const flair = $(el).find(".linkflairlabel").first().text().trim();
    const url = a("url");
    const external = /^https?:\/\//.test(url) && !/^https?:\/\/(www\.|old\.|i\.|v\.)?(reddit\.com|redd\.it)\//.test(url) ? url : "";
    const github = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+/.test(external);
    // In these subreddits "Claude Code" is in every other title, so the general topic filter is too wide here:
    // a post counts when it links a GitHub repo or names a skill / plugin / MCP server; humour and memes never.
    if (!title || /humou?r|meme|funny/i.test(flair)) return;
    if (!(github || (REDDIT_TOPIC.test(title) && looksOnTopic(title)))) return;
    out.push({
      url: `https://www.reddit.com${a("permalink")}`,
      title,
      text: flair ? `[${flair}]` : "",
      author: a("author") || undefined,
      subreddit: a("subreddit") || undefined,
      created_at: a("timestamp") ? new Date(Number(a("timestamp"))).toISOString() : null,
      upvotes: Number(a("score")) || 0,
      comments: Number(a("comments-count")) || 0,
      links: external ? [external] : [],
    });
  });
  return out;
}

// ── Manual inbox: sightings gathered by hand (an AI session reading Reddit in a browser with the owner) ────────
// Reddit answers 404 to anonymous requests from Actions since 2026-11-17 and its API closed to new apps, so once
// a day a session reads the subreddits in the owner's browser and commits inbox/<YYYY-MM-DD>-<source>.json.
// Every run re-reads the files of the last INBOX_DAYS days; the same URL is the same item (no duplicates).
// Counters are a snapshot at reading time — a fresh post's counter counts as "since creation", nothing more.
// The file is data like any collector's output: links and figures in it are checked the same way.

const INBOX_DAYS = 3;

const fileSchema = z.object({
  source: z.string(), // "reddit"
  collected_at: z.string(),
  items: z.array(
    z.object({
      url: z.string().url(),
      title: z.string().min(1),
      text: z.string().default(""),
      author: z.string().optional(),
      subreddit: z.string().optional(),
      created_at: z.string().nullable().optional(),
      upvotes: z.number().int().nonnegative().optional(),
      comments: z.number().int().nonnegative().optional(),
      links: z.array(z.string().url()).default([]),
    }),
  ),
});
export type InboxFile = z.input<typeof fileSchema>;

export function parseInbox(json: string, now = Date.now()): RawItem[] {
  const f = fileSchema.parse(JSON.parse(json));
  if (Date.parse(f.collected_at) < now - INBOX_DAYS * 86400_000) return [];
  return f.items.map((it) => {
    const repo = it.links.find((l) => /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+/.test(l));
    return {
      url: it.url,
      title: it.title.slice(0, 300),
      text: `${it.subreddit ? `r/${it.subreddit}: ` : ""}${it.text}`.slice(0, 2000),
      author: it.author,
      ...(repo ? { link: repo } : {}),
      links: it.links.slice(0, 20),
      createdAt: parseDate(it.created_at ?? undefined),
      metrics: {
        ...(it.upvotes !== undefined ? { upvotes: it.upvotes } : {}),
        ...(it.comments !== undefined ? { comments: it.comments } : {}),
      },
    };
  });
}

/** Source url: file://inbox/<source> — reads inbox/*-<source>.json from the checkout. */
export const inboxCollector: Collector = {
  async collect(source) {
    const name = new URL(source.url).pathname.replace(/^\/+/, "") || "reddit";
    const dir = (JSON.parse(source.config || "{}") as { dir?: string }).dir ?? "inbox";
    let files: string[] = [];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith(`-${name}.json`)).sort().slice(-INBOX_DAYS);
    } catch {
      return []; // no inbox yet
    }
    return files.flatMap((f) => parseInbox(readFileSync(join(dir, f), "utf8")));
  },
};
