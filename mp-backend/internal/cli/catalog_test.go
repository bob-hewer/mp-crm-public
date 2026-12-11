package cli

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestCommandLookupPreservesDefaultsAndIsolatesChanges(t *testing.T) {
	registry := newCommands()
	cmd, _ := registry.Command("echo")
	params, err := Normalize(cmd.Params, map[string]any{"text": "", "intervalMs": json.Number("0")})
	if err != nil || params["text"] != "" || params["intervalMs"] != int64(0) || params["count"] != int64(3) {
		t.Fatalf("%v %v", params, err)
	}
	cmd.Params["count"].CLI.Flags[0] = "--corrupt"
	cmd.Params["text"] = Field{}
	cmd.Examples[0].Argv[0] = "broken"
	cmd, _ = registry.Command("echo")
	if cmd.Params["count"].CLI.Flags[0] != "--count" || cmd.Params["text"].Type != "string" || cmd.Examples[0].Argv[0] != "echo" {
		t.Fatal("command lookup exposed mutable registry state")
	}
}

func TestRejectInvalidJSON(t *testing.T) {
	for _, raw := range [][]byte{[]byte(`{"a":1,"a":2}`), []byte(`{}{}`), {'"', 0xff, '"'}} {
		if _, err := parseJSON(raw); err == nil {
			t.Errorf("accepted invalid JSON %q", raw)
		}
	}
}

func TestIntegerParameters(t *testing.T) {
	zero := int64(0)
	fields := map[string]Field{"size": {Type: "integer", Required: true, Min: &zero}}
	for _, value := range []any{nil, json.Number("1e3"), json.Number("+1"), json.Number("01"), json.Number("1.0"), json.Number("9223372036854775808"), 1.0, -1} {
		_, err := Normalize(fields, map[string]any{"size": value})
		if err == nil || !strings.Contains(err.Error(), "params.size") {
			t.Fatalf("%v: %v", value, err)
		}
	}
	out, err := Normalize(fields, map[string]any{"size": json.Number("9223372036854775807")})
	if err != nil || out["size"] != int64(9223372036854775807) {
		t.Fatalf("%v %v", out, err)
	}
	if _, err := Normalize(fields, map[string]any{"size": 0, "extra": false}); err == nil {
		t.Fatal("accepted unknown parameter")
	}
}

func TestMaximumJSONDepth(t *testing.T) {
	for _, depth := range []int{32, 33} {
		raw := []byte(strings.Repeat("[", depth) + "true" + strings.Repeat("]", depth))
		_, err := parseJSON(raw)
		if (depth <= 32) != (err == nil) {
			t.Fatalf("depth %d: %v", depth, err)
		}
	}
}

func TestOptionalValuesAndUnicodeLength(t *testing.T) {
	length := int64(2)
	fields := map[string]Field{
		"flag":  {Type: "boolean", Default: true},
		"label": {Type: "string"},
		"word":  {Type: "string", MinLength: &length},
	}
	out, err := Normalize(fields, map[string]any{"flag": false, "word": "🦊я"})
	if err != nil || out["flag"] != false {
		t.Fatalf("%v %v", out, err)
	}
	if _, present := out["label"]; present {
		t.Fatal("absent optional value was added")
	}
	for _, bad := range []any{"🦊", nil} {
		if _, err := Normalize(fields, map[string]any{"word": bad}); err == nil {
			t.Fatalf("accepted word %v", bad)
		}
	}
}
