/** One edit to the box: replace [from, to) with `insert`, then put the caret at `caret`. */
export interface ListEdit {
  from: number;
  to: number;
  insert: string;
  caret: number;
}

interface Item {
  indent: string;
  /** The number of a numbered item; null for a bullet. */
  n: number | null;
  /** What follows the number ("." ")" "、" "．"), or the bullet itself. */
  mark: string;
  gap: string;
  /** Length of indent + marker + gap: where the item's own words begin. */
  head: number;
}

// "1. x" and "1) x" need the space ("1.5 mm" is not a list); "1、x" and "1．x" are written without one.
const NUMBERED = /^([ \t]*)(\d{1,9})(?:([.)])([ \t]+)|([、．])([ \t]*))/;
const BULLET = /^([ \t]*)([-*+•])([ \t]+)/;

function itemOf(line: string): Item | null {
  const m = NUMBERED.exec(line);
  if (m) return { indent: m[1]!, n: Number(m[2]), mark: m[3] ?? m[5]!, gap: m[4] ?? m[6] ?? '', head: m[0].length };
  const b = BULLET.exec(line);
  if (b) return { indent: b[1]!, n: null, mark: b[2]!, gap: b[3]!, head: b[0].length };
  return null;
}

/**
 * A new line asked for inside a list item: the edit that starts the next item ("2. " after "1. …", "- " after "- …"),
 * renumbering the items that follow when they counted on from this one. On an item with nothing written, the edit
 * takes its marker away instead, which is how a list ends. Null when the caret is not in a list item, so the box
 * breaks the line as it always did.
 */
export function continueList(text: string, start: number, end: number): ListEdit | null {
  if (start !== end) return null;
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const nl = text.indexOf('\n', start);
  const lineEnd = nl < 0 ? text.length : nl;
  const line = text.slice(lineStart, lineEnd);
  const item = itemOf(line);
  if (!item || start - lineStart < item.head) return null;
  if (!line.slice(item.head).trim()) return { from: lineStart, to: lineEnd, insert: '', caret: lineStart };

  const marker = item.n === null ? item.mark : `${item.n + 1}${item.mark}`;
  const head = `\n${item.indent}${marker}${item.gap}`;
  const caret = start + head.length;
  if (item.n === null) return { from: start, to: start, insert: head, caret };

  // The items after this one, as long as they count on from it (2, 3, 4 after 1) in the same style: each moves up one.
  let insert = head + text.slice(start, lineEnd);
  let to = lineEnd;
  let expect = item.n + 1;
  while (to < text.length) {
    const nextEnd = text.indexOf('\n', to + 1);
    const next = text.slice(to + 1, nextEnd < 0 ? text.length : nextEnd);
    const it = itemOf(next);
    if (!it || it.n !== expect || it.indent !== item.indent || it.mark !== item.mark) break;
    insert += `\n${it.indent}${expect + 1}${it.mark}${next.slice(it.indent.length + String(expect).length + it.mark.length)}`;
    to = nextEnd < 0 ? text.length : nextEnd;
    expect += 1;
  }
  if (to === lineEnd) return { from: start, to: start, insert: head, caret };
  return { from: start, to, insert, caret };
}
