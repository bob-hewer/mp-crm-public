package protocol_test

import (
	"encoding/json"
	"strings"
	"testing"

	"mpcrm/internal/protocol"
	"mpcrm/resources"
)

func change(t *testing.T, edit func(map[string]any)) []byte {
	t.Helper()
	var spec map[string]any
	if err := json.Unmarshal(resources.Protocol(), &spec); err != nil {
		t.Fatal(err)
	}
	edit(spec)
	raw, err := json.Marshal(spec)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func echo(spec map[string]any) map[string]any {
	return spec["commands"].(map[string]any)["echo"].(map[string]any)
}
func count(spec map[string]any) map[string]any {
	return echo(spec)["params"].(map[string]any)["count"].(map[string]any)
}
func TestCatalogControlsValuesAndTemplates(t *testing.T) {
	raw := change(t, func(s map[string]any) {
		count(s)["default"] = 9
		echo(s)["events"].(map[string]any)["item"].(map[string]any)["text"] = "{{{index}}} {text}"
	})
	cat, err := protocol.Load(raw)
	if err != nil {
		t.Fatal(err)
	}
	cmd, _ := cat.Command("echo")
	p, err := protocol.Normalize(cmd.Params, map[string]any{"text": "", "intervalMs": json.Number("0")})
	if err != nil || p["text"] != "" || p["count"] != int64(9) || p["intervalMs"] != int64(0) {
		t.Fatalf("%v %v", p, err)
	}
	data := map[string]any{"index": 1, "text": "\n{index} 🦊"}
	msg := cmd.Events["item"]
	out, err := msg.Render(data)
	if err != nil || out != "{1} \n{index} 🦊" {
		t.Fatalf("%q %v", out, err)
	}
	cmd.Params["count"].CLI.Flags[0] = "--corrupt"
	cmd.Params["text"] = protocol.Field{}
	delete(msg.Schema.Properties, "text")
	cmd, _ = cat.Command("echo")
	if cmd.Params["count"].CLI.Flags[0] != "--count" || cmd.Events["item"].Schema.Properties["text"].Type != "string" || cmd.Params["text"].Type != "string" {
		t.Fatal("command lookup exposed mutable catalog state")
	}
}

func TestRejectInvalidCatalog(t *testing.T) {
	for name, edit := range map[string]func(map[string]any){
		"wrong-case key":      func(s map[string]any) { s["CLI"] = s["cli"]; delete(s, "cli") },
		"reserved alias":      func(s map[string]any) { count(s)["cli"].(map[string]any)["flags"] = []string{"-h"} },
		"global alias":        func(s map[string]any) { count(s)["cli"].(map[string]any)["flags"] = []string{"--output"} },
		"unknown field":       func(s map[string]any) { count(s)["minimum"] = 6 },
		"null default":        func(s map[string]any) { count(s)["default"] = nil },
		"invalid default":     func(s map[string]any) { count(s)["default"] = 0 },
		"required default":    func(s map[string]any) { count(s)["required"] = true },
		"invalid enum":        func(s map[string]any) { count(s)["enum"] = []any{3, 3} },
		"wrong constraint":    func(s map[string]any) { count(s)["minLength"] = 2 },
		"unresolved template": func(s map[string]any) { echo(s)["result"].(map[string]any)["text"] = "{missing}" },
		"required on root": func(s map[string]any) {
			echo(s)["result"].(map[string]any)["schema"].(map[string]any)["required"] = false
		},
		"local shutdown flag": func(s map[string]any) {
			s["commands"].(map[string]any)["start"].(map[string]any)["allowDuringShutdown"] = false
		},
		"missing params": func(s map[string]any) { delete(echo(s), "params") },
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := protocol.Load(change(t, edit)); err == nil {
				t.Fatal("invalid catalog was accepted")
			}
		})
	}
	for _, raw := range [][]byte{[]byte(`{"a":1,"\u0061":2}`), []byte(`{}{}`), {'"', 0xff, '"'}} {
		var v any
		if err := protocol.Decode(raw, &v); err == nil {
			t.Fatalf("invalid JSON accepted: %q", raw)
		}
	}
}

func TestNormalization(t *testing.T) {
	zero := int64(0)
	fields := map[string]protocol.Field{"items": {Type: "array", Required: true, Items: &protocol.Field{Type: "object", Properties: map[string]protocol.Field{"size": {Type: "integer", Required: true, Min: &zero}}}}}
	for _, value := range []any{nil, json.Number("1e3"), json.Number("+1"), json.Number("01"), json.Number("1.0"), json.Number("9223372036854775808"), 1.0, -1} {
		_, err := protocol.Normalize(fields, map[string]any{"items": []any{map[string]any{"size": value}}})
		if err == nil || !strings.Contains(err.Error(), "items[0].size") {
			t.Fatalf("%v: %v", value, err)
		}
	}
	out, err := protocol.Normalize(fields, map[string]any{"items": []any{map[string]any{"size": json.Number("9223372036854775807")}}})
	if err != nil || out["items"].([]any)[0].(map[string]any)["size"] != int64(9223372036854775807) {
		t.Fatalf("%v %v", out, err)
	}
	_, err = protocol.Normalize(fields, map[string]any{"items": []any{map[string]any{"size": 0, "extra": false}}})
	if err == nil {
		t.Fatal("accepted unknown nested field")
	}
}

func TestMaximumJSONDepth(t *testing.T) {
	for _, depth := range []int{32, 33} {
		raw := []byte(strings.Repeat("[", depth) + "true" + strings.Repeat("]", depth))
		var value any
		err := protocol.Decode(raw, &value)
		if (depth <= 32) != (err == nil) {
			t.Fatalf("depth %d: %v", depth, err)
		}
	}
}

func TestCatalogSize(t *testing.T) {
	source := string(resources.Protocol())
	limit := 1 << 20
	padded := source + strings.Repeat(" ", limit-len(source))
	if _, err := protocol.Load([]byte(padded)); err != nil {
		t.Fatal(err)
	}
	if _, err := protocol.Load([]byte(padded + " ")); err == nil {
		t.Fatal("oversize catalog was accepted")
	}
}

func TestOptionalValuesAndUnicodeLength(t *testing.T) {
	length := int64(2)
	fields := map[string]protocol.Field{
		"flag":  {Type: "boolean", Default: true},
		"label": {Type: "string"},
		"word":  {Type: "string", MinLength: &length},
	}
	out, err := protocol.Normalize(fields, map[string]any{"flag": false, "word": "🦊я"})
	if err != nil || out["flag"] != false {
		t.Fatalf("%v %v", out, err)
	}
	if _, present := out["label"]; present {
		t.Fatal("absent optional value was added")
	}
	for _, bad := range []any{"🦊", nil} {
		if _, err := protocol.Normalize(fields, map[string]any{"word": bad}); err == nil {
			t.Fatalf("accepted word %v", bad)
		}
	}
}

func TestMessageFormatAndTemplateGrammar(t *testing.T) {
	raw := change(t, func(s map[string]any) { delete(echo(s)["result"].(map[string]any), "text") })
	catalog, err := protocol.Load(raw)
	if err != nil {
		t.Fatal(err)
	}
	cmd, _ := catalog.Command("echo")
	rendered, err := cmd.Result.Render(map[string]any{"count": 3})
	if err != nil || rendered != "{\n  \"count\": 3\n}" {
		t.Fatalf("JSON fallback %q: %v", rendered, err)
	}
	for _, pattern := range []string{"{", "}", "{count.upper}", "{count} }", "{optional}", "{arr}"} {
		t.Run(pattern, func(t *testing.T) {
			raw := change(t, func(s map[string]any) {
				result := echo(s)["result"].(map[string]any)
				fields := result["schema"].(map[string]any)["properties"].(map[string]any)
				fields["optional"] = map[string]any{"type": "string"}
				fields["arr"] = map[string]any{"type": "array", "required": true, "items": map[string]any{"type": "integer"}}
				result["text"] = pattern
			})
			if _, err := protocol.Load(raw); err == nil {
				t.Fatal("invalid template accepted")
			}
		})
	}
}
