import { expect, it } from 'vitest';

import {
  compareReplies,
  inspectDiscussion,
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
