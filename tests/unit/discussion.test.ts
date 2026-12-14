import { expect, it } from 'vitest';

import {
  compareReplies,
  discussionAdditions,
  discussionCoverage,
  inspectDiscussion,
  safeDiscussionUrl,
  threadsToInspect
} from '../../src/monitor/discussion.js';

it('detects replies on old posts, baselines new threads, and retains absent posts', async () => {
  const initial = await inspectDiscussion(
    [
      { id: 'old', replyCount: 1 },
      { id: 'absent', replyCount: 1 }
    ],
    undefined,
    () => Promise.resolve(['first'])
  );
  const next = await inspectDiscussion(
    [
      { id: 'old', replyCount: 2 },
      { id: 'new', replyCount: 1 }
    ],
    initial.baseline,
    (post) => Promise.resolve(post.id === 'new' ? ['existing'] : ['first', 'second'])
  );
  expect(next.newPosts).toEqual(['new']);
  expect(next.newReplies).toEqual([{ postId: 'old', replyId: 'second' }]);
  expect(next.baseline.posts.has('absent')).toBe(true);
  expect(initial.baseline.posts.get('old')?.replyCount).toBe(1);
});

it.each([
  { index: [] },
  { index: [{ id: '', replyCount: 0 }] },
  { index: [{ id: 'post', replyCount: -1 }] },
  { index: [{ id: 'post', replyCount: 0.5 }] },
  {
    index: [
      { id: 'post', replyCount: 1 },
      { id: 'post', replyCount: 2 }
    ]
  }
])('rejects invalid index data before reading threads: $index', async ({ index }) => {
  const read = () => Promise.reject(new Error('unexpected thread read'));
  await expect(inspectDiscussion(index, undefined, read)).rejects.toThrow(
    /index is empty|Invalid discussion index|Inconsistent reply counts/u
  );
});

it('does not baseline missing reply identities when the feed has no reply count', async () => {
  await expect(
    inspectDiscussion([{ id: 'post', replyCount: null }], undefined, () => Promise.resolve(['']))
  ).rejects.toThrow('all counted replies');
});

const snapshot = (document: unknown) => `snapshot\nsummary\n${JSON.stringify(document)}`;

it('reports complete coverage counts and rejects incomplete or malformed diagnostics', () => {
  const coverage = { discovered: 4, due: 3, checked: 1, backlog: 2, incomplete: 1 };
  expect(discussionCoverage(snapshot({ coverage }))).toContain('1 of 3 due threads checked');
  for (const observed of [
    undefined,
    { ...coverage, backlog: -1 },
    { ...coverage, checked: 0.5 },
    { ...coverage, discovered: '4' }
  ])
    expect(discussionCoverage(snapshot({ coverage: observed }))).toBeUndefined();
  expect(discussionCoverage('no document')).toBeUndefined();
});

it('discards malformed additions and bounds text without exposing unusable URLs', () => {
  expect(discussionAdditions('no document')).toEqual([]);
  expect(discussionAdditions(snapshot({ additions: {} }))).toEqual([]);
  expect(
    discussionAdditions(
      snapshot({
        additions: [
          null,
          8,
          { kind: 'like', text: 'not an addition' },
          { kind: 'reply', text: false },
          { kind: 'post', text: '  ', url: 'http://example.test/no' },
          { kind: 'reply', text: 'x'.repeat(4001), url: 'https://example.test/thread#reply' }
        ]
      })
    )
  ).toEqual([
    { kind: 'post', text: '(text unavailable)' },
    { kind: 'reply', text: 'x'.repeat(4000) + '…', url: 'https://example.test/thread#reply' }
  ]);
  for (const url of [
    null,
    'not a URL',
    'https://user@example.test/',
    'https://:password@example.test/'
  ])
    expect(safeDiscussionUrl(url)).toBeUndefined();
});

it('rejects a partial thread instead of accepting the new reply count', async () => {
  await expect(
    inspectDiscussion([{ id: 'old', replyCount: 2 }], undefined, () => Promise.resolve(['first']))
  ).rejects.toThrow('all counted replies');
});

it('checks older posts with changed or unknown reply counts and skips unchanged counts', () => {
  const checked = new Map([
    ['same', { replyCount: 2, seenReplyIds: ['r1', 'r2'] }],
    ['older', { replyCount: 2, seenReplyIds: ['r1', 'r2'] }],
    ['unknown', { replyCount: null, seenReplyIds: [] }]
  ]);
  const posts = [
    { id: 'same', replyCount: 2 },
    { id: 'older', replyCount: 3 },
    { id: 'unknown', replyCount: null },
    { id: 'new', replyCount: 0 }
  ];
  expect(threadsToInspect(posts, checked).map((post) => post.id)).toEqual([
    'older',
    'unknown',
    'new'
  ]);
});

it('baselines existing replies, keeps deleted IDs, and reports only unseen IDs', () => {
  expect(compareReplies(undefined, ['a', 'a'])).toEqual({ added: [], seenReplyIds: ['a'] });
  expect(compareReplies({ replyCount: 2, seenReplyIds: ['a', 'b'] }, ['b', 'c', 'c'])).toEqual({
    added: ['c'],
    seenReplyIds: ['a', 'b', 'c']
  });
});
