package formula

import (
	"errors"
	"regexp"
	"strings"
	"unicode/utf8"
)

type Program struct {
	Version      int          `json:"version"`
	Result       string       `json:"result"`
	Dependencies []string     `json:"dependencies"`
	Root         *Instruction `json:"root"`
}

// Instruction is the transport projection of a checked tree. It is never
// accepted back from a client for evaluation or for generating SQL.
type Instruction struct {
	Op       string         `json:"op"`
	Value    string         `json:"value,omitempty"`
	Path     string         `json:"path,omitempty"`
	Name     string         `json:"name,omitempty"`
	Args     []*Instruction `json:"args,omitempty"`
	location span
}

// UsesClock reports whether direct evaluation depends on TODAY or NOW.
func (f *Formula) UsesClock() bool {
	if f == nil {
		return false
	}
	if f.Op == "call" && (f.Name == "TODAY" || f.Name == "NOW") || f.Left.UsesClock() || f.Right.UsesClock() {
		return true
	}
	for _, arg := range f.Args {
		if arg.UsesClock() {
			return true
		}
	}
	return false
}

func (n *Instruction) UsesClock() bool {
	if n == nil {
		return false
	}
	if n.Op == "call" && (n.Name == "TODAY" || n.Name == "NOW") {
		return true
	}
	for _, arg := range n.Args {
		if arg.UsesClock() {
			return true
		}
	}
	return false
}

// UsesClock reports transitive formula-time dependency, including nested calls.
func (p *Program) UsesClock() bool {
	return p != nil && p.Root.UsesClock()
}

func instruction(f *Formula) *Instruction {
	n := &Instruction{location: f.location, Op: f.Op, Name: f.Name, Value: f.Number, Path: f.Field}
	if f.Op == "text" {
		n.Value = f.Text
	}
	if f.Op == "source" {
		n.Path = f.Source
	}
	if f.Left != nil {
		n.Args = []*Instruction{instruction(f.Left), instruction(f.Right)}
	}
	for _, a := range f.Args {
		n.Args = append(n.Args, instruction(a))
	}
	return n
}

// Bind each path once, in source order. The caller supplies kinds from
// authorized metadata, never from the current (possibly empty) row.
func Compile(text string, kindOf func(string) (string, error)) (*Program, error) {
	return CompileWithNumber(text, kindOf, NumberTag{})
}

// CompileWithNumber binds one optional, explicitly named server input.
// Direct insertion in a template uses its text form. Every formula, even
// a block consisting of just the tag, receives the underlying integer.
func CompileWithNumber(text string, kindOf func(string) (string, error), number NumberTag) (*Program, error) {
	p, err := compileProgram(text, kindOf, number)
	if err != nil || number.Tag == "" {
		return p, err
	}
	if !number.bind(p.Root) {
		return nil, ErrInvalid
	}
	return p, nil
}

func compileProgram(text string, kindOf func(string) (string, error), number NumberTag) (*Program, error) {
	if len(text) > MaxBytes || strings.TrimSpace(text) == "" || !utf8.ValidString(text) || strings.ContainsRune(text, 0) {
		return nil, ErrInvalid
	}
	p := &Program{Version: 1, Dependencies: []string{}}
	kinds := map[string]string{}
	var bindingErr error
	bind := func(key string) (string, error) {
		if number.Tag != "" && key == number.Tag {
			return "integer", nil
		}
		if k, ok := kinds[key]; ok {
			return k, nil
		}
		if kindOf == nil {
			return "", ErrInvalid
		}
		k, err := kindOf(key)
		if err == nil && k == "" {
			err = ErrInvalid
		}
		if err != nil {
			bindingErr = err
			return "", err
		}
		kinds[key] = k
		p.Dependencies = append(p.Dependencies, key)
		return k, nil
	}
	// A complete expression has priority. Only a text field in a sequence
	// of direct insertions can turn an arithmetic-looking line into a label.
	var nodes int
	var scalarError error
	if !strings.Contains(text, "{{") {
		f, err := parseBody(text, &nodes, true, 0)
		scalarError = err
		if err == nil {
			kind, err := f.ResultKind(bind)
			scalarError = err
			// Unresolved references cannot become text. Retrying them as a template
			// would repeatedly compile a failing chain of field dependencies.
			if bindingErr != nil {
				return nil, err
			}
			if err == nil {
				if strings.HasSuffix(kind, "[]") {
					return nil, f.location.issue(f.Op, ErrInvalid)
				}
				p.Root, p.Result = instruction(f), kind
				return p, nil
			}
			if strings.ContainsAny(text, "()") || f.Op == "field" || f.Op == "source" {
				return nil, err
			}
		}
	}
	if err := p.compileTemplate(text, bind, number); err != nil {
		var d *diagnostic
		if scalarError != nil && !errors.As(err, &d) {
			return nil, scalarError
		}
		return nil, err
	}
	return p, nil
}

// Block and field delimiters can be adjacent, e.g. {{{qty} * {price}}}.
// Consume the closing brace of an inner field before looking for a block end.
func blockEnd(s string) int {
	for i := 2; i < len(s); i++ {
		switch s[i] {
		case '"':
			end := quotedEnd(s[i:])
			if end == 0 {
				return -1
			}
			i += end - 1
		case '{':
			end := strings.IndexByte(s[i:], '}')
			if end < 0 || !formulaTag.MatchString(s[i:i+end+1]) {
				return -1
			}
			i += end
		case '}':
			if strings.HasPrefix(s[i:], "}}") {
				return i + 2
			}
			return -1
		}
	}
	return -1
}

var formulaTag = regexp.MustCompile(`^\{` + PathToken + `\}$`)
var functionStart = regexp.MustCompile(`[a-zA-Z_][a-zA-Z_0-9]*\s*\(`)
var literalText = regexp.MustCompile(`[^0-9+*/().,^%<>=!\s-]`)

func (p *Program) compileTemplate(s string, bind func(string) (string, error), number NumberTag) error {
	root := &Instruction{Op: "template"}
	total := len(s)
	nodes := 1
	literal, block, textField, call := false, false, false, false
	for len(s) > 0 {
		if nodes >= MaxNodes {
			return ErrInvalid
		}
		offset := total - len(s)
		if s[0] == '}' {
			return (span{offset, offset + 1}).issue("token", ErrInvalid)
		}
		if s[0] != '{' {
			end := strings.IndexAny(s, "{}")
			if end < 0 {
				end = len(s)
			}
			value := s[:end]
			literal = literal || literalText.MatchString(value)
			call = call || functionStart.MatchString(value)
			root.Args = append(root.Args, &Instruction{Op: "text", Value: value})
			nodes++
			s = s[end:]
			continue
		}
		isBlock := strings.HasPrefix(s, "{{")
		end := strings.IndexByte(s, '}') + 1
		if isBlock {
			end = blockEnd(s)
			block = true
		}
		if end <= 0 {
			return (span{offset, total}).issue("tag", ErrInvalid)
		}
		body := s[:end]
		if isBlock {
			body = body[2 : end-2]
			offset += 2
		}
		f, err := parseBody(body, &nodes, true, offset)
		if err != nil {
			return err
		}
		kind, err := f.ResultKind(bind)
		if err != nil {
			return err
		}
		if strings.HasSuffix(kind, "[]") {
			return f.location.issue(f.Op, ErrInvalid)
		}
		if end == len(s) && len(root.Args) == 0 {
			p.Root, p.Result = instruction(f), kind
			return nil
		}
		textField = textField || kind == "text"
		part := instruction(f)
		if !isBlock && number.Tag != "" && part.Op == "field" && part.Path == number.Tag {
			part.Value = number.Width()
		}
		root.Args = append(root.Args, part)
		s = s[end:]
	}
	// A broken numeric formula must not silently become a text result.
	if !block && (call || !literal && !textField) {
		return ErrInvalid
	}
	p.Root, p.Result = root, "text"
	return nil
}

// Clone isolates callers of a metadata view from the published program.
func (p *Program) Clone() *Program {
	copy := *p
	copy.Dependencies = append([]string{}, p.Dependencies...)
	copy.Root = p.Root.clone()
	return &copy
}
func (n *Instruction) clone() *Instruction {
	copy := *n
	if n.Args != nil {
		copy.Args = make([]*Instruction, len(n.Args))
		for i, a := range n.Args {
			copy.Args[i] = a.clone()
		}
	}
	return &copy
}
