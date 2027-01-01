import '@fontsource-variable/jetbrains-mono/index.css'
import { CodeBlock } from '@tiptap/extension-code-block'
import { TextSelection } from '@tiptap/pm/state'
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { lazy, Suspense, type KeyboardEvent, useContext, useState } from 'react'
import { DocumentContext } from './RichTextMedia'

const Monaco = lazy(async () => {
  try {
    return await import('./DocumentCodeEditor')
  } catch {
    return { default: Source }
  }
})

const languages = {
  javascript: 'JavaScript', typescript: 'TypeScript', json: 'JSON', html: 'HTML', css: 'CSS', sql: 'SQL',
  python: 'Python', go: 'Go', java: 'Java', cpp: 'C++', csharp: 'C#', php: 'PHP',
  rust: 'Rust', shell: 'Shell', markdown: 'Markdown', yaml: 'YAML',
}
const aliases: Record<string, string> = {
  js: 'javascript', ts: 'typescript', py: 'python', sh: 'shell', bash: 'shell',
  md: 'markdown', yml: 'yaml', 'c++': 'cpp', 'c#': 'csharp',
}

function Source({ label, value, disabled, onChange }: {
  label: string; value: string; disabled?: boolean; onChange: (value: string) => void
}) {
  return <textarea className="w-full resize-y bg-transparent font-[inherit]" spellCheck={false}
    aria-label={label} value={value} rows={Math.min(20, value.split('\n').length + 1)}
    readOnly={disabled} onChange={event => onChange(event.target.value)} />
}

function CodeView({ node, editor, getPos, updateAttributes, selected }: NodeViewProps) {
  const { t, dark } = useContext(DocumentContext)
  const [failed, setFailed] = useState(false)
  const disabled = !editor.isEditable
  const language: string = node.attrs.language || ''
  const syntax = Object.hasOwn(aliases, language) ? aliases[language] : Object.hasOwn(languages, language) ? language : 'plaintext'
  const source = node.textContent
  const monaco = typeof Worker !== 'undefined' && !window.matchMedia?.('(pointer: coarse)').matches

  function update(text: string) {
    const pos = getPos()
    if (disabled || pos == null || source === text) return
    const tr = editor.state.tr.insertText(text, pos + 1, pos + node.nodeSize - 1)
    editor.view.dispatch(tr)
  }
  function exit() {
    const pos = getPos()
    if (pos == null || disabled) return
    const tr = editor.state.tr
    const after = pos + node.nodeSize
    if (tr.doc.resolve(after).nodeAfter?.type.name !== 'paragraph') {
      tr.insert(after, editor.schema.nodes.paragraph.create())
    }
    editor.view.dispatch(tr.setSelection(TextSelection.create(tr.doc, after + 1)).scrollIntoView())
    editor.view.focus()
  }
  const input = { label: t('codeBlock'), value: source, disabled, onChange: update }
  const fallback = <Source {...input} />
  return <NodeViewWrapper data-document-code="" contentEditable={false}
    className={'min-w-0 rounded-md border border-divider bg-elevated ' + (selected ? 'ring-2 ring-accent' : '')}
    onKeyDown={(event: KeyboardEvent) => {
      event.stopPropagation()
      if (event.key === 'Escape' && !(event.target instanceof HTMLSelectElement)) {
        event.preventDefault()
        exit()
      }
    }}>
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-divider px-2 py-1 text-sm">
      <select aria-label={t('codeLanguage')} value={language} disabled={disabled}
        className="rounded bg-surface px-1 py-0.5" onChange={event => updateAttributes({ language: event.target.value || null })}>
        <option value="">{t('codePlain')}</option>
        {language && !Object.hasOwn(languages, language) && <option>{language}</option>}
        {Object.entries(languages).map(([id, name]) => <option value={id} key={id}>{name}</option>)}
      </select>
      <button type="button" className="rounded px-1 hover:bg-surface" onClick={async () => {
        try {
          await navigator.clipboard.writeText(source)
          setFailed(false)
        } catch { setFailed(true) }
      }}>{t('copyCode')}</button>
      {failed && <span role="alert">{t('fieldCopyFailed')}</span>}
    </div>
    <div className="relative overflow-hidden px-1 py-2 text-sm leading-6" style={{ fontFamily: '"JetBrains Mono Variable", monospace' }}>
      {monaco && !disabled ? <Suspense fallback={fallback}>
        <Monaco {...input} ref={null} code={{ language: syntax, dark }} />
      </Suspense> : fallback}
    </div>
  </NodeViewWrapper>
}

// ProseMirror owns history and serialization. Monaco is a view of the
// existing codeBlock text node, with its own caret and keyboard events.
export const DocumentCode = CodeBlock.extend({
  atom: true,
  isolating: true,
  addNodeView: () => ReactNodeViewRenderer(CodeView),
})
