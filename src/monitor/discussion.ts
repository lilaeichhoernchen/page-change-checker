export interface PostIndexEntry {
  id: string;
  replyCount: number | null;
}

export interface CheckedThread {
  /** Count from the index at the time the reply scan was validated. */
  replyCount: number | null;
  seenReplyIds: readonly string[];
}

/** Never skip a thread with unknown counts or a failed/incomplete prior scan. */
export function threadsToInspect(
  posts: readonly PostIndexEntry[],
  checked: ReadonlyMap<string, CheckedThread>
): PostIndexEntry[] {
  return posts.filter((post) => {
    const previous = checked.get(post.id);
    return !previous || post.replyCount === null || previous.replyCount !== post.replyCount;
  });
}

/** Retain previously seen IDs even if replies were deleted or temporarily hidden. */
export function compareReplies(previous: CheckedThread | undefined, currentIds: readonly string[]) {
  const seen = new Set(previous?.seenReplyIds);
  const added: string[] = [];
  for (const id of currentIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (previous) added.push(id);
  }
  return { added, seenReplyIds: [...seen] };
}

export interface DiscussionBaseline {
  posts: ReadonlyMap<string, CheckedThread>;
}

export interface DiscussionDelta {
  newPosts: string[];
  newReplies: { postId: string; replyId: string }[];
  baseline: DiscussionBaseline;
}

export type DiscussionAddition = { kind: 'post' | 'reply'; text: string; url?: string };

export function discussionCoverage(snapshot: string): string | undefined {
  const document = snapshot.split('\n')[2];
  if (!document) return;
  const { coverage } = JSON.parse(document) as { coverage?: Record<string, unknown> };
  if (!coverage) return;
  const { discovered, due, checked, backlog, incomplete } = coverage;
  if (
    ![discovered, due, checked, backlog, incomplete].every(
      (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    )
  )
    return;
  return `Discussion coverage: ${Number(discovered)} posts discovered; ${Number(checked)} of ${Number(due)} due threads checked; ${Number(backlog)} still due, including ${Number(incomplete)} incomplete.`;
}

export function safeDiscussionUrl(value: unknown): string | undefined {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  return url?.protocol === 'https:' && !url.username && !url.password ? url.href : undefined;
}

/** Render actual additions, not counters, internal IDs, or the prior run's
 * alert. An unavailable body must not make an otherwise valid scan fail. */
export function discussionAdditions(snapshot: string): DiscussionAddition[] {
  const document = snapshot.split('\n')[2];
  if (!document) return [];
  const parsed = JSON.parse(document) as { additions?: unknown };
  if (!Array.isArray(parsed.additions)) return [];
  const rows: DiscussionAddition[] = [];
  for (const candidate of parsed.additions as unknown[]) {
    if (!candidate || typeof candidate !== 'object') continue;
    const { kind, text, url } = candidate as Partial<DiscussionAddition>;
    if ((kind !== 'post' && kind !== 'reply') || typeof text !== 'string') continue;
    const trimmed = text.trim();
    const safeText = trimmed.slice(0, 4000) + (trimmed.length > 4000 ? '…' : '');
    const safeUrl = safeDiscussionUrl(url);
    rows.push({ kind, text: safeText || '(text unavailable)', ...(safeUrl && { url: safeUrl }) });
  }
  return rows;
}

/** The reader must return the complete thread, or throw. Commit the returned
 * baseline together with its events only after all requested reads succeed. */
export async function inspectDiscussion(
  index: readonly PostIndexEntry[],
  previous: DiscussionBaseline | undefined,
  readThread: (post: PostIndexEntry) => Promise<readonly string[]>
): Promise<DiscussionDelta> {
  if (!index.length) throw new Error('Discussion index is empty or not ready');
  const distinct = new Map<string, PostIndexEntry>();
  for (const post of index) {
    if (
      !post.id ||
      (post.replyCount !== null && (!Number.isSafeInteger(post.replyCount) || post.replyCount < 0))
    )
      throw new Error('Invalid discussion index entry');
    const earlier = distinct.get(post.id);
    if (earlier && earlier.replyCount !== post.replyCount)
      throw new Error('Inconsistent reply counts in discussion index');
    distinct.set(post.id, post);
  }
  const posts = new Map(previous?.posts);
  const newPosts = previous ? [...distinct.keys()].filter((id) => !posts.has(id)) : [];
  const newReplies: DiscussionDelta['newReplies'] = [];
  for (const post of threadsToInspect([...distinct.values()], posts)) {
    const ids = await readThread(post);
    if (ids.some((id) => !id) || (post.replyCount !== null && new Set(ids).size < post.replyCount))
      throw new Error('Discussion thread did not expose all counted replies');
    const delta = compareReplies(posts.get(post.id), ids);
    for (const replyId of delta.added) newReplies.push({ postId: post.id, replyId });
    posts.set(post.id, { replyCount: post.replyCount, seenReplyIds: delta.seenReplyIds });
  }
  return { newPosts, newReplies, baseline: { posts } };
}
