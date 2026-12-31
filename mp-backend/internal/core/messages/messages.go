// Package messages formats portable references using only the current reader's projection.
package messages

import (
	"encoding/json"
	"math"
	"regexp"
	"strconv"
	"strings"
)

type TargetRef struct {
	Scope     string   `json:"scope"`
	ObjectKey string   `json:"objectKey,omitempty"`
	ID        string   `json:"id,omitempty"`
	Path      []string `json:"path"`
}

type LabelRef struct {
	Kind   string    `json:"kind"`
	Target TargetRef `json:"target"`
}

type MessageRef struct {
	Kind   string         `json:"kind,omitempty"`
	Key    string         `json:"key"`
	Params map[string]any `json:"params,omitempty"`
}

type Context struct {
	Locale    string
	Factory   map[string]string
	Overrides map[string]string
	Label     func(TargetRef) string
}

const (
	limit       = 16384
	maxEntries  = 32
	maxDepth    = 8
	maxVisits   = 256
	unavailable = "—"
)

var token = regexp.MustCompile(`\{\{[^{}]*\}\}|\{(@?[a-zA-Z_][\w.-]*)(\|[^{}]*)?\}`)
var decimal = regexp.MustCompile(`^-?([0-9]+)(\.[0-9]+)?$`)

type renderer struct {
	Context
	ru        bool
	remaining int
}

func Language(locale string) string {
	locale = strings.ToLower(locale)
	if locale == "ru" || strings.HasPrefix(locale, "ru-") {
		return "ru"
	}
	return "en"
}

func RenderMessage(ref MessageRef, ctx Context) string {
	r := renderer{ctx, Language(ctx.Locale) == "ru", maxVisits}
	result, ok := r.message(ref, 1)
	if !ok {
		return unavailable
	}
	return result
}

func (r *renderer) message(ref MessageRef, depth int) (string, bool) {
	r.remaining--
	pattern, ok := r.Factory[ref.Key]
	if depth > maxDepth || r.remaining < 0 || !ok || ref.Key == "" || len(ref.Key) > limit || len(ref.Params) > maxEntries {
		return "", false
	}
	if override, ok := r.Overrides[ref.Key]; ok {
		pattern = override
	}
	if len(pattern) > limit {
		return "", false
	}
	values := make(map[string]string, len(ref.Params))
	for name, arg := range ref.Params {
		if name == "" || len(name) > limit {
			return "", false
		}
		text, ok := r.argument(arg, depth)
		if !ok {
			return "", false
		}
		values[name] = text
	}
	var out strings.Builder
	offset := 0
	for _, m := range token.FindAllStringSubmatchIndex(pattern, -1) {
		if m[2] < 0 {
			continue
		}
		r.remaining--
		if r.remaining < 0 {
			return "", false
		}
		out.WriteString(pattern[offset:m[0]])
		name := pattern[m[2]:m[3]]
		var text string
		if key, link := strings.CutPrefix(name, "@"); link {
			text, ok = r.message(MessageRef{Key: key}, depth+1)
		} else {
			arg, present := ref.Params[name]
			if !present {
				return "", false
			}
			if m[4] >= 0 {
				text, ok = r.plural(arg, pattern[m[4]:m[5]])
			} else {
				text, ok = values[name]
			}
		}
		if !ok || len(text)+out.Len() > limit {
			return "", false
		}
		out.WriteString(text)
		offset = m[1]
	}
	out.WriteString(pattern[offset:])
	return out.String(), out.Len() <= limit
}

func scalar(a any) (string, bool) {
	switch v := a.(type) {
	case nil:
		return unavailable, true
	case string:
		return v, len(v) <= limit
	case bool:
		return strconv.FormatBool(v), true
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return "", false
		}
		if v == 0 {
			return "0", true
		}
		b, _ := json.Marshal(v)
		return string(b), true
	case int:
		return scalar(float64(v))
	case int64:
		return scalar(float64(v))
	}
	return "", false
}

func (r *renderer) plural(a any, pattern string) (string, bool) {
	s, ok := scalar(a)
	parts := strings.Split(pattern, "|")
	if !ok || len(parts) != 5 {
		return "", false
	}
	m := decimal.FindStringSubmatch(s)
	if m == nil {
		return "", false
	}
	if m[2] != "" {
		return parts[4], true
	}
	if !r.ru {
		if strings.TrimLeft(m[1], "0") == "1" {
			return parts[1], true
		}
		return parts[4], true
	}
	last, _ := strconv.Atoi(m[1][max(0, len(m[1])-2):])
	if last < 11 || last > 14 {
		switch last % 10 {
		case 1:
			return parts[1], true
		case 2, 3, 4:
			return parts[2], true
		}
	}
	return parts[3], true
}

func (r *renderer) argument(arg any, depth int) (string, bool) {
	list, ok := arg.([]any)
	if !ok {
		return r.atom(arg, depth)
	}
	if len(list) > maxEntries {
		return "", false
	}
	var out strings.Builder
	for i, a := range list {
		if i > 0 {
			key := "crm.listSeparator"
			if len(list) == 2 {
				key = "crm.listPair"
			} else if i == len(list)-1 {
				key = "crm.listLast"
			}
			join, ok := r.message(MessageRef{Key: key}, depth+1)
			if !ok {
				return "", false
			}
			out.WriteString(join)
		}
		s, ok := r.atom(a, depth)
		if !ok || len(s)+out.Len() > limit {
			return "", false
		}
		out.WriteString(s)
	}
	return out.String(), true
}

func (r *renderer) atom(arg any, depth int) (string, bool) {
	r.remaining--
	if r.remaining < 0 {
		return "", false
	}
	switch v := arg.(type) {
	case MessageRef:
		if v.Kind == "message" {
			return r.message(v, depth+1)
		}
	case LabelRef:
		if v.Kind == "label" {
			return r.label(v.Target)
		}
	case map[string]any:
		// JSON interface values are maps. Only explicit discriminants can invoke a resolver.
		switch v["kind"] {
		case "message":
			key, ok := v["key"].(string)
			params, valid := v["params"].(map[string]any)
			if _, present := v["params"]; !ok || present && !valid {
				return "", false
			}
			return r.message(MessageRef{Key: key, Params: params}, depth+1)
		case "label":
			target, ok := v["target"].(map[string]any)
			if !ok {
				return "", false
			}
			scope, _ := target["scope"].(string)
			object, hasObject := target["objectKey"].(string)
			id, hasID := target["id"].(string)
			_, objectPresent := target["objectKey"]
			_, idPresent := target["id"]
			raw, ok := target["path"].([]any)
			if !ok || len(raw) > maxEntries || objectPresent && !hasObject || idPresent && !hasID {
				return "", false
			}
			path := make([]string, len(raw))
			for i, part := range raw {
				path[i], _ = part.(string)
			}
			return r.label(TargetRef{Scope: scope, ObjectKey: object, ID: id, Path: path})
		}
	default:
		return scalar(v)
	}
	return "", false
}

func (r *renderer) label(t TargetRef) (caption string, ok bool) {
	if t.Scope == "" || len(t.Scope) > limit || len(t.ObjectKey) > limit || len(t.ID) > limit || t.Path == nil || len(t.Path) > maxEntries {
		return "", false
	}
	for _, p := range t.Path {
		if p == "" || len(p) > limit {
			return "", false
		}
	}
	if r.Label != nil {
		// A caller-supplied resolver can fail while formatting another error.
		defer func() {
			if recover() != nil {
				caption, ok = "", false
			}
		}()
		if s := r.Label(t); s != "" {
			return s, len(s) <= limit
		}
	}
	return unavailable, true
}
