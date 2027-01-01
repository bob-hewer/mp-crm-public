import 'monaco-editor/languages/definitions/javascript/register.js'
import 'monaco-editor/languages/definitions/typescript/register.js'
import 'monaco-editor/languages/definitions/html/register.js'
import 'monaco-editor/languages/definitions/css/register.js'
import 'monaco-editor/languages/definitions/sql/register.js'
import 'monaco-editor/languages/definitions/python/register.js'
import 'monaco-editor/languages/definitions/go/register.js'
import 'monaco-editor/languages/definitions/java/register.js'
import 'monaco-editor/languages/definitions/cpp/register.js'
import 'monaco-editor/languages/definitions/csharp/register.js'
import 'monaco-editor/languages/definitions/php/register.js'
import 'monaco-editor/languages/definitions/rust/register.js'
import 'monaco-editor/languages/definitions/shell/register.js'
import 'monaco-editor/languages/definitions/markdown/register.js'
import 'monaco-editor/languages/definitions/yaml/register.js'
import { languages } from 'monaco-editor/editor/editor.api.js'
import MonacoEditor from './MonacoEditor'

// Highlight JSON locally. The standalone document editor has no JSON
// language service and must never follow schemas embedded in pasted code.
languages.register({ id: 'json' })
languages.setMonarchTokensProvider('json', {
  tokenizer: { root: [
    [/"(?:[^"\\]|\\.)*"(?=\s*:)/, 'key'],
    [/"(?:[^"\\]|\\.)*"/, 'string'],
    [/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/, 'number'],
    [/\b(?:true|false|null)\b/, 'keyword'],
  ] },
})

export default MonacoEditor
