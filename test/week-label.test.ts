import assert from 'node:assert/strict';
import test from 'node:test';
import { cellWidth, stripAnsi } from '../src/columns.js';
import { buildFrame, type FrameMode } from '../src/frame.js';
import type { PersistedState } from '../src/types.js';
import { config, state } from './narrow-fixture.js';

// A week is written "7d" everywhere on the dashboard: column titles, gauges,
// the narrow summary and the help overlay. No other spelling of it may reach
// the screen.
const WIDTHS = [40, 60, 80, 120];
const OTHER_SPELLINGS = /wk|1w|week|overall/i;

const frame = (data: PersistedState, width: number, mode: FrameMode = 'normal', selectedId = 'cred-alice.long.address@example.com'): string[] =>
  buildFrame(config, data, { width, height: 40, selectedId, mode, message: '', sortByHeadroom: false }).map(stripAnsi);

test('no other spelling of a week is left in the frame at 40, 60, 80 and 120 columns', () => {
  for (const width of WIDTHS) {
    for (const data of [state]) {
      for (const [mode, selected] of [['normal', undefined], ['help', undefined], ['normal', 'cred-carol@example.com']] as const) {
        const lines = frame(data, width, mode, selected);
        for (const line of lines) assert.doesNotMatch(line, OTHER_SPELLINGS, `width ${width} ${mode}: ${JSON.stringify(line)}`);
        assert.ok(lines.every((line) => cellWidth(line) <= width), `width ${width} ${mode}: no line wider than the terminal`);
        assert.ok(lines.some((line) => /\b7d\b/.test(line)), `width ${width} ${mode}: the week is shown as 7d`);
      }
    }
  }
});

test('each account box titles its week as 7d and narrow section rules keep the figures aligned', () => {
  const wide = frame(state, 120);
  for (const box of ['Claude accounts', 'Codex accounts']) {
    const header = wide[wide.findIndex((line) => line.includes(`─ ${box}`)) + 1]!;
    assert.match(header, /\b7d\b/);
  }
  const narrow = frame(state, 60);
  assert.match(narrow.find((line) => line.startsWith('─ Claude'))!, /\b7d\b/);
  assert.match(narrow.find((line) => line.startsWith('─ Codex'))!, /\b7d\b/);
});

test('the shorter titles keep the wide columns and the narrow figures aligned', () => {
  for (const width of [80, 120]) {
    const lines = frame(state, width);
    // Claude's and Codex's 7d titles start in the same column, as do their 5h ones.
    const titles = ['Claude accounts', 'Codex accounts'].map((box) => lines[lines.findIndex((line) => line.includes(box)) + 1]!);
    assert.equal(titles.length, 2, `width ${width}: one title row per account box`);
    const at = (line: string, needle: string): number => cellWidth(line.slice(0, line.indexOf(needle)));
    assert.equal(at(titles[0]!, ' 7d'), at(titles[1]!, ' 7d'), `width ${width}: 7d titles line up`);
    assert.equal(at(titles[0]!, '5h'), at(titles[1]!, '5h'), `width ${width}: 5h titles line up`);
  }
  for (const width of [40, 60]) {
    const lines = frame(state, width);
    const column = (needle: string, figure: string): number => {
      const text = lines.find((line) => line.includes(needle))!; const at = text.indexOf(figure);
      assert.ok(at >= 0, `width ${width}: ${needle} shows ${figure}`);
      return cellWidth(text.slice(0, at + figure.length));
    };
    // alice (Claude 7d) and carol (Codex 7d) share the second cell.
    assert.equal(column('alice', '84%'), column('carol@', '75%'), `width ${width}`);
  }
});
