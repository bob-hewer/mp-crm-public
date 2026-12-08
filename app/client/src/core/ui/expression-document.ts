import type { JSONContent } from '@tiptap/core';
import { Fragment, Slice, type Node } from '@tiptap/pm/model';
import { TextSelection, type Transaction } from '@tiptap/pm/state';
import type { ExpressionToken } from './expression-token';

export const tokenType = 'expressionToken';
export const breakType = 'expressionBreak';

type Tokenize = (source: string) => readonly ExpressionToken[];

export function expressionDocument(source: string, tokenize: Tokenize): JSONContent {
  const content: JSONContent[] = [];
  function append(text: string) {
    for (const part of text.split(/(\r\n|\r|\n)/)) {
      if (!part) continue;
      content.push(
        /^[\r\n]/.test(part)
          ? { type: breakType, attrs: { source: part } }
          : { type: 'text', text: part },
      );
    }
  }
  let offset = 0;
  for (const token of tokenize(source)) {
    append(source.slice(offset, token.from));
    content.push({
      type: tokenType,
      attrs: { source: token.source, label: token.label, title: token.title ?? null },
    });
    offset = token.to;
  }
  append(source.slice(offset));
  return { type: 'doc', content: [{ type: 'paragraph', content }] };
}

function leafSource(node: Node) {
  if (node.type.name === tokenType || node.type.name === breakType)
    return String(node.attrs['source']);
  return node.text ?? '';
}

export function expressionSource(content: Node | Fragment) {
  const fragment = content instanceof Fragment ? content : content.content;
  return fragment.textBetween(0, fragment.size, '\n', leafSource);
}

export function sourceOffset(doc: Node, position: number) {
  return doc.content.textBetween(0, position, '\n', leafSource).length;
}

// ProseMirror counts a token and a line break as one position, regardless of the authored length.
export function documentPosition(doc: Node, offset: number, bias: -1 | 1 = 1) {
  let consumed = 0;
  let position = 1;
  doc.forEach((block, blockOffset, index) => {
    if (offset <= consumed && index > 0) return;
    if (index > 0) consumed++;
    block.forEach((node, at) => {
      if (offset < consumed) return;
      const length = leafSource(node).length;
      position = blockOffset + at + 1;
      if (offset < consumed + length) {
        if (node.isText) position += offset - consumed;
        else if (offset > consumed && bias === 1) position++;
      } else {
        position += node.nodeSize;
      }
      consumed += length;
    });
  });
  return position;
}

export function updateExpressionDocument(
  transaction: Transaction,
  source: string,
  tokenize: Tokenize,
  anchor: number,
  head = anchor,
) {
  const target = transaction.doc.type.schema.nodeFromJSON(expressionDocument(source, tokenize));
  const current = transaction.doc;
  const start = current.content.findDiffStart(target.content);
  if (start !== null) {
    const end = current.content.findDiffEnd(target.content);
    if (end) {
      // When equal suffix and prefix overlap an insertion, keep both ends outside the prefix.
      const overlap = Math.max(0, start - Math.min(end.a, end.b));
      transaction.replace(start, end.a + overlap, target.slice(start, end.b + overlap));
    }
  }
  return transaction.setSelection(
    TextSelection.create(
      transaction.doc,
      documentPosition(transaction.doc, anchor),
      documentPosition(transaction.doc, head),
    ),
  );
}

export function expressionClipboard(source: string, doc: Node, tokenize: Tokenize) {
  const parsed = doc.type.schema.nodeFromJSON(expressionDocument(source, tokenize));
  return new Slice(parsed.firstChild?.content ?? Fragment.empty, 0, 0);
}
