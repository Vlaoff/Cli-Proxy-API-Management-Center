import { describe, expect, test } from 'bun:test';
import { draftFromBoard, orderTierMembers, resolveRoute } from '../src/features/routing/logic';
import { parseRoutingStrategy } from '../src/hooks/useVisualConfig';
import { normalizeAuthFilesResponse } from '../src/services/api/authFiles';
import { buildRoutingBoard, readRoutingSettings } from '../src/services/api/routing';
import type { AuthFileItem } from '../src/types/authFile';

const RAW = { routing: { strategy: 'soonest-reset', 'session-affinity': true } };
const HOUR = 3_600_000;

const FILES: AuthFileItem[] = [
  {
    name: 'claude-late.json',
    type: 'claude',
    usageWindow: { resetAtMs: 6 * 24 * HOUR, usedPercent: 10 },
  },
  {
    name: 'claude-soon.json',
    type: 'claude',
    usageWindow: { resetAtMs: 20 * HOUR, usedPercent: 24 },
  },
  { name: 'claude-fresh.json', type: 'claude' },
  { name: 'codex.json', type: 'codex', usageWindow: { resetAtMs: 2 * HOUR, usedPercent: null } },
];

describe('soonest-reset routing', () => {
  test('reads the strategy instead of falling back to round-robin', () => {
    expect(readRoutingSettings(RAW).strategy).toBe('soonest-reset');
    expect(parseRoutingStrategy('soonest-reset')).toBe('soonest-reset');
  });

  test('ranks each provider by reset, unknown reset first, without a traffic split', () => {
    const board = buildRoutingBoard(RAW, FILES);
    const preview = resolveRoute(
      board,
      draftFromBoard(board),
      { channels: {}, credentials: {} },
      null,
      0
    );
    const byKey = Object.fromEntries(
      preview.tiers[0].members.map((member) => [member.key, [member.rank, member.share]])
    );
    expect(byKey).toEqual({
      'cred:claude-fresh.json': [1, null],
      'cred:claude-soon.json': [2, null],
      'cred:claude-late.json': [3, null],
      'cred:codex.json': [1, null],
    });
  });

  test('ranks a credential with no usage left last, even when it resets first', () => {
    const board = buildRoutingBoard(RAW, [
      { name: 'a-spent.json', type: 'codex', usageWindow: { resetAtMs: HOUR, usedPercent: 100 } },
      { name: 'b-left.json', type: 'codex', usageWindow: { resetAtMs: 2 * HOUR, usedPercent: 28 } },
    ]);
    const draft = draftFromBoard(board);
    const preview = resolveRoute(board, draft, { channels: {}, credentials: {} }, null, 0);
    const ranks = Object.fromEntries(preview.tiers[0].members.map(({ key, rank }) => [key, rank]));
    expect(ranks).toEqual({ 'cred:b-left.json': 1, 'cred:a-spent.json': 2 });
  });

  test('a standby credential with usage left comes before a spent preferred one', () => {
    const rank = (usedPercent: number) => {
      const board = buildRoutingBoard(RAW, [
        { name: 'a.json', type: 'codex', usageWindow: { resetAtMs: HOUR, usedPercent } },
        {
          name: 'b.json',
          type: 'codex',
          priority: -10,
          usageWindow: { resetAtMs: 2 * HOUR, usedPercent: 13 },
        },
      ]);
      const catalog = { channels: {}, credentials: {} };
      return resolveRoute(board, draftFromBoard(board), catalog, null, 0).tiers.map(
        (tier) => tier.members[0].rank
      );
    };
    expect(rank(100)).toEqual([2, 1]);
    expect(rank(40)).toEqual([1, null]);
  });

  test('shows each provider as one line, its next credential first', () => {
    const board = buildRoutingBoard(RAW, FILES);
    const draft = draftFromBoard(board);
    const preview = resolveRoute(board, draft, { channels: {}, credentials: {} }, null, 0);
    const routes = new Map(preview.tiers[0].members.map((member) => [member.key, member]));
    const members = draft.tiers[0].memberKeys.map((key) =>
      board.members.find((member) => member.key === key)!
    );
    expect(orderTierMembers(members, routes, 'soonest-reset').map((member) => member.key)).toEqual([
      'cred:claude-fresh.json',
      'cred:claude-soon.json',
      'cred:claude-late.json',
      'cred:codex.json',
    ]);
    expect(orderTierMembers(members, routes, 'round-robin')).toEqual(members);
  });

  test('other strategies carry no rank', () => {
    const board = buildRoutingBoard({ routing: { strategy: 'round-robin' } }, FILES);
    const preview = resolveRoute(
      board,
      draftFromBoard(board),
      { channels: {}, credentials: {} },
      null,
      0
    );
    expect(preview.tiers[0].members.every((member) => member.rank === null)).toBe(true);
  });

  test('normalizes the reset window the backend exposes', () => {
    const response = normalizeAuthFilesResponse({
      files: [
        { name: 'a.json', quota_reset_at: '2026-11-13T05:00:00Z', quota_used_percent: 24 },
        { name: 'b.json', quota_reset_at: '2026-11-14T08:00:00Z' },
        { name: 'c.json' },
      ],
    });
    expect(response.files.map((file) => file.usageWindow)).toEqual([
      { resetAtMs: Date.parse('2026-11-13T05:00:00Z'), usedPercent: 24 },
      { resetAtMs: Date.parse('2026-11-14T08:00:00Z'), usedPercent: null },
      undefined,
    ]);
  });
});
