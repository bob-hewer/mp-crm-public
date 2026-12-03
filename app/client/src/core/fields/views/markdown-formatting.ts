import type { MarkdownCommand } from './markdown-live-preview';
import { isolateHistory } from '@codemirror/commands';
import { syntaxTree } from '@codemirror/language';
import { EditorSelection, Transaction, type EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';

const inline = { Highlight: '==', Bold: '**', Italic: '_', Strike: '~~', Code: '`' } as const;
const inlineNodes = {
  Highlight: 'Highlight',
  Bold: 'StrongEmphasis',
  Italic: 'Emphasis',
  Strike: 'Strikethrough',
  Code: 'InlineCode',
} as const;
type InlineFormat = keyof typeof inline;
function formatInline(view: EditorView, format: InlineFormat, opening: string) {
  const { state } = view;
  const marker = inline[format];
  return state.changeByRange((range) => {
    const selected = state.sliceDoc(range.from, range.to);
    const content = selected.trim();
    if (!content) return { range };
    const from = range.from + selected.indexOf(content);
    const to = from + content.length;
    const select = (start: number, end: number) =>
      range.anchor <= range.head
        ? EditorSelection.range(start, end)
        : EditorSelection.range(end, start);
    let node = syntaxTree(state).resolveInner(from, 1);
    while (true) {
      if (node.name === inlineNodes[format]) {
        const open = node.firstChild;
        const close = node.lastChild;
        const tint =
          open && format === 'Highlight'
            ? (/^(success|info|warning|danger):/.exec(state.sliceDoc(open.to, node.to))?.[0] ?? '')
            : '';
        if (
          open &&
          close &&
          from >= open.from &&
          from <= open.to + tint.length &&
          to >= close.from &&
          to <= close.to
        ) {
          if (format === 'Highlight' && opening !== marker + tint) {
            return {
              changes: {
                from: open.to,
                to: open.to + tint.length,
                insert: opening.slice(marker.length),
              },
              range: select(
                open.from + opening.length,
                close.from + opening.length - marker.length - tint.length,
              ),
            };
          }
          return {
            changes: [
              { from: open.from, to: open.to + tint.length },
              { from: close.from, to: close.to },
            ],
            range: select(open.from, close.from - (open.to - open.from) - tint.length),
          };
        }
      }
      if (!node.parent) break;
      node = node.parent;
    }
    // CommonMark permits intraword emphasis with asterisks only.
    const intraword =
      format === 'Italic' &&
      (/\p{L}|\p{N}/u.test(state.sliceDoc(Math.max(0, from - 1), from)) ||
        /\p{L}|\p{N}/u.test(state.sliceDoc(to, to + 1)));
    const left = intraword ? '*' : opening;
    return {
      changes: [
        { from, insert: left },
        { from: to, insert: intraword ? '*' : marker },
      ],
      range: select(from + opening.length, to + opening.length),
    };
  });
}

const blockMarker = /^(?:#{1,6}[ \t]+|>[ \t]+|[-+*][ \t]+(?:\[[ xX]\][ \t]+)?|\d{1,9}[.)][ \t]+)/u;

export function inlineFormat(command: MarkdownCommand): InlineFormat | undefined {
  const key = command.kind === 'marker' ? 'Highlight' : command.kind;
  return Object.hasOwn(inline, key) ? (key as InlineFormat) : undefined;
}

function enclosingFormat(state: EditorState, command: MarkdownCommand) {
  const { from, to } = state.selection.main;
  const format = inlineFormat(command);
  for (const side of [1, -1] as const) {
    for (let node = syntaxTree(state).resolveInner(from, side); node;) {
      if (node.to >= to) {
        if (format && node.name === inlineNodes[format]) {
          const open = node.firstChild;
          const close = node.lastChild;
          if (open && close && from >= open.to && to <= close.from) {
            const tint =
              format === 'Highlight'
                ? (/^(success|info|warning|danger):/.exec(
                    state.sliceDoc(open.to, close.from),
                  )?.[0] ?? '')
                : '';
            if (format !== 'Highlight' || command.prefix === '==' + tint + '==') return node;
          }
        }
        if (command.kind === 'codeBlock' && node.name === 'FencedCode') return node;
        if (command.kind === 'horizontalRule' && node.name === 'HorizontalRule') return node;
        if (
          node.name === 'Blockquote' &&
          ['callout', 'block'].includes(command.kind) &&
          state.doc.lineAt(node.from).text.trimEnd() === command.prefix.split('\n')[0]
        )
          return node;
      }
      if (!node.parent) break;
      node = node.parent;
    }
  }
}

function matchesMarker(marker: string, command: MarkdownCommand) {
  switch (command.kind) {
    case 'orderedList':
      return /^\d+[.)]\s+$/.test(marker);
    case 'bulletList':
      return /^[-+*]\s+$/.test(marker);
    case 'taskList':
      return /^[-+*]\s+\[[ xX]\]\s+$/.test(marker);
    default:
      return marker.trimEnd() === command.prefix.trimEnd();
  }
}

export function formatActive(state: EditorState, command: MarkdownCommand) {
  if (
    inlineFormat(command) ||
    ['codeBlock', 'horizontalRule', 'callout', 'block'].includes(command.kind)
  )
    return Boolean(enclosingFormat(state, command));
  const { from, to } = state.selection.main;
  const last = state.doc.lineAt(Math.max(from, to - 1)).number;
  for (let n = state.doc.lineAt(from).number; n <= last; n++) {
    const line = state.doc.line(n);
    const text = line.text.trimStart();
    if (!matchesMarker(blockMarker.exec(text)?.[0] ?? '', command)) return false;
    const at = line.to - text.length;
    for (let node = syntaxTree(state).resolveInner(at, 1); node;) {
      if (node.name === 'FencedCode' || node.name === 'CodeBlock') return false;
      if (node.name === 'Blockquote' && /^>\s*\[!/.test(state.doc.lineAt(node.from).text))
        return false;
      if (!node.parent) break;
      node = node.parent;
    }
  }
  return true;
}

export function applyMarkdownFormat(view: EditorView, command: MarkdownCommand) {
  if (!canApplyMarkdownFormat(view.state, command)) return;
  const annotations = [Transaction.userEvent.of('input.format'), isolateHistory.of('full')];
  const format = inlineFormat(command);
  const active = enclosingFormat(view.state, command);
  if (active) {
    const { state } = view;
    const first = state.doc.lineAt(active.from);
    const last = state.doc.lineAt(active.to);
    const edits = [];
    if (format && active.firstChild && active.lastChild) {
      const { from, to, empty } = state.selection.main;
      const open = active.firstChild;
      const close = active.lastChild;
      const start = open.to + (format === 'Highlight' ? command.cursor - 2 : 0);
      const left = state.sliceDoc(open.from, start);
      const right = state.sliceDoc(close.from, close.to);
      if (!empty && from > start) edits.push({ from, insert: right });
      else edits.push({ from: open.from, to: start });
      if (!empty && to < close.from) edits.push({ from: to, insert: left });
      else edits.push({ from: close.from, to: close.to });
    } else if (command.kind === 'horizontalRule') edits.push({ from: active.from, to: active.to });
    else {
      edits.push({ from: first.from, to: Math.min(first.to + 1, state.doc.length) });
      if (command.kind === 'codeBlock') {
        if (active.lastChild?.name === 'CodeMark' && last.number > first.number)
          edits.push({ from: Math.max(first.to + 1, last.from - 1), to: last.to });
      } else
        for (let n = first.number + 1; n <= last.number; n++) {
          const line = state.doc.line(n);
          const prefix = /^\s*> ?/.exec(line.text)?.[0];
          if (prefix) edits.push({ from: line.from, to: line.from + prefix.length });
        }
    }
    const changes = state.changes(edits);
    view.dispatch({ changes, selection: state.selection.map(changes, 1), annotations });
    return;
  }
  if (format) {
    view.dispatch({
      ...formatInline(view, format, command.prefix.slice(0, command.cursor)),
      annotations,
    });
    return;
  }
  const { state } = view;
  const { from, to, empty } = state.selection.main;
  const first = state.doc.lineAt(from);
  const last = state.doc.lineAt(to > from ? to - 1 : to);
  if (['horizontalRule', 'codeBlock', 'callout', 'block'].includes(command.kind)) {
    const content = empty ? '' : state.sliceDoc(from, to);
    const start = from > first.from ? '\n' : '';
    const end = to < last.to ? '\n' : '';
    const opening = command.prefix.slice(0, command.cursor);
    const body = ['callout', 'block'].includes(command.kind)
      ? content.replaceAll('\n', '\n> ')
      : content;
    const insert = start + opening + body + command.prefix.slice(command.cursor) + end;
    const pos = from + start.length + opening.length;
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: pos, head: pos + body.length },
      annotations,
    });
    return;
  }
  const lines = [];
  for (let number = first.number; number <= last.number; number++) {
    const line = state.doc.line(number);
    const indent = /^\s*/u.exec(line.text)?.[0].length ?? 0;
    const marker = blockMarker.exec(line.text.slice(indent))?.[0] ?? '';
    lines.push({ start: line.from + indent, marker });
  }
  const expected = (index: number) =>
    command.kind === 'orderedList' ? `${index + 1}. ` : command.prefix;
  const remove = lines.every(({ marker }) => matchesMarker(marker, command));
  const changes = state.changes(
    lines.map(({ start, marker }, index) => ({
      from: start,
      to: start + marker.length,
      insert: remove ? '' : expected(index),
    })),
  );
  view.dispatch({ changes, selection: state.selection.map(changes, 1), annotations });
}

/** Structural commands edit entire lines. Inline commands edit only the selected text. */
export function canApplyMarkdownFormat(state: EditorState, command: MarkdownCommand) {
  const { from, to } = state.selection.main;
  const inline = Boolean(inlineFormat(command));
  const first = state.doc.lineAt(from);
  const last = state.doc.lineAt(Math.max(from, to - 1));
  const tree = syntaxTree(state);
  let allowed = true;
  tree.iterate({
    from: first.from,
    to: last.to,
    enter(node) {
      if (!allowed || node.to < first.from || node.from > last.to) return false;
      const containsSelection = node.from <= from && to <= node.to;
      if (
        inline &&
        ['HeaderMark', 'ListMark', 'TaskMarker', 'QuoteMark'].includes(node.name) &&
        from < node.to &&
        to > node.from
      ) {
        allowed = false;
        return false;
      }
      if (node.name === 'FencedCode' || node.name === 'CodeBlock') {
        allowed = node.name === 'FencedCode' && command.kind === 'codeBlock' && containsSelection;
        return false;
      }
      if (node.name === 'HorizontalRule') {
        allowed = command.kind === 'horizontalRule' && containsSelection;
        return false;
      }
      if (node.name === 'Blockquote') {
        const header = state.doc.lineAt(node.from);
        const kind = /^>\s*\[!(block-)?(?:note|info|warning|success|danger)\]/i.exec(header.text);
        if (kind && (first.number <= header.number || !inline)) {
          allowed = containsSelection && command.prefix.split('\n')[0] === header.text.trimEnd();
          return false;
        }
      }
      if (inline && node.name === 'InlineCode' && from < node.to && to > node.from) {
        allowed = command.kind === 'Code' && containsSelection;
        return false;
      }
    },
  });
  return allowed;
}
