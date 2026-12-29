import { describe, expect, it } from 'vitest';
import {
  addDebt,
  emptyNinoGuild,
  getIsoWeekKey,
  getTopBaka,
  incrementBaka,
  pickRandomEntry,
  removeDebt,
  settleDebt,
  splitIntoTeams,
} from '../src/suite/ninoBot.js';

describe('ninoBot helpers', () => {
  it('splits odd and even rosters evenly into teams', () => {
    const teams = splitIntoTeams(['A', 'B', 'C', 'D', 'E'], 2, () => 0.1);
    expect(teams).toHaveLength(2);
    expect(teams[0].length + teams[1].length).toBe(5);
    expect(Math.abs(teams[0].length - teams[1].length)).toBe(1);

    const three = splitIntoTeams(['A', 'B', 'C'], 5, () => 0.5);
    expect(three).toHaveLength(3);
  });

  it('picks a random entry or returns null for empty input', () => {
    expect(pickRandomEntry(['  ', ''])).toBeNull();
    expect(pickRandomEntry(['LoL', 'Val', 'CS2'], () => 0.99)).toBe('CS2');
  });

  it('adds, settles, and removes debts immutably', () => {
    const initial = emptyNinoGuild('2026-W52');
    const added = addDebt(initial, 'u1', 'u2', '1 ly trà sữa', 100_000);
    expect(initial.debts).toHaveLength(0);
    expect(added.next.debts).toHaveLength(1);

    const settled = settleDebt(added.next, added.entry.id);
    expect(settled.found).toBe(true);
    expect(settled.next.debts[0].settled).toBe(true);
    expect(settleDebt(settled.next, added.entry.id).found).toBe(false);

    const removed = removeDebt(settled.next, added.entry.id);
    expect(removed.found).toBe(true);
    expect(removed.next.debts).toHaveLength(0);
    expect(removeDebt(removed.next, 'nope').found).toBe(false);
  });

  it('tracks weekly baka counts and resets on ISO week rollover', () => {
    let data = emptyNinoGuild('2026-W52');
    data = incrementBaka(data, 'u1', '2026-W52').next;
    data = incrementBaka(data, 'u2', '2026-W52').next;
    data = incrementBaka(data, 'u1', '2026-W52').next;

    expect(getTopBaka(data, '2026-W52')).toEqual([
      { userId: 'u1', count: 2 },
      { userId: 'u2', count: 1 },
    ]);
    expect(getTopBaka(data, '2027-W01')).toEqual([]);

    const rolled = incrementBaka(data, 'u3', '2027-W01');
    expect(rolled.count).toBe(1);
    expect(rolled.next.bakaCounts).toEqual({ u3: 1 });
    expect(getIsoWeekKey(new Date('2026-12-29T00:00:00Z'))).toMatch(/^2026-W\d{2}$/);
  });
});
