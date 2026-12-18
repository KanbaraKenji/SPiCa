import { describe, expect, it } from 'vitest';
import { continueList } from './list-continue';

/** The text with `|` where the caret is, after a new line is asked for there; null when the box is left to break the line itself. */
function after(marked: string): string | null {
  const at = marked.indexOf('|');
  const text = marked.replace('|', '');
  const edit = continueList(text, at, at);
  if (!edit) return null;
  const out = text.slice(0, edit.from) + edit.insert + text.slice(edit.to);
  return `${out.slice(0, edit.caret)}|${out.slice(edit.caret)}`;
}

describe('a new line inside a list item in the message box', () => {
  it('starts the next number, in the style the item was written in', () => {
    expect(after('1. Model: X200|')).toBe('1. Model: X200\n2. |');
    expect(after('9) nine|')).toBe('9) nine\n10) |');
    expect(after('1、第一项|')).toBe('1、第一项\n2、|');
    expect(after('前言\n  3.  three|')).toBe('前言\n  3.  three\n  4.  |');
  });

  it('starts the next bullet', () => {
    expect(after('- one|')).toBe('- one\n- |');
    expect(after('  * one|')).toBe('  * one\n  * |');
  });

  it('carries what is after the caret into the new item', () => {
    expect(after('1. Model: |X200')).toBe('1. Model: \n2. |X200');
  });

  it('moves the items that counted on from this one up by one, and leaves the rest alone', () => {
    expect(after('1. a|\n2. b\n3. c\n\n4. later')).toBe('1. a\n2. |\n3. b\n4. c\n\n4. later');
    expect(after('1. a|\n5. b')).toBe('1. a\n2. |\n5. b');
    expect(after('1. a|\n2) b')).toBe('1. a\n2. |\n2) b');
  });

  it('on an item with nothing written, takes the marker away', () => {
    expect(after('1. a\n2. |')).toBe('1. a\n|');
    expect(after('- a\n- |\nend')).toBe('- a\n|\nend');
  });

  it('leaves every other line to the box', () => {
    expect(after('plain text|')).toBeNull();
    expect(after('1.5 mm|')).toBeNull();
    expect(after('-5 degrees|')).toBeNull();
    expect(after('|1. a')).toBeNull();
    expect(after('1. a\n|')).toBeNull();
    expect(continueList('1. abc', 3, 6)).toBeNull();
  });
});
