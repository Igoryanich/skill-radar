import { catalogCollector, githubListCollector } from "./catalog.ts";
import { inboxCollector } from "./inbox.ts";
import { githubSearchCollector, githubTrendingCollector } from "./github.ts";
import { rssCollector, telegramCollector } from "./rss.ts";
import { skillsShCollector } from "./skills.ts";
import { blueskyCollector, hfPostsCollector, hnCollector, huggingfaceCollector, redditCollector } from "./social.ts";
import type { Collector, SourceKind } from "./types.ts";

export const collectors: Record<SourceKind, Collector> = {
  github_trending: githubTrendingCollector,
  github_search: githubSearchCollector,
  hn: hnCollector,
  reddit: redditCollector,
  huggingface: huggingfaceCollector,
  rss: rssCollector,
  telegram: telegramCollector,
  bluesky: blueskyCollector,
  skills_sh: skillsShCollector,
  catalog: catalogCollector,
  github_list: githubListCollector,
  inbox: inboxCollector,
  hf_posts: hfPostsCollector,
};
