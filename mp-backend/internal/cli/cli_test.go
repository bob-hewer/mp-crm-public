package cli

import (
	"encoding/json"
	"strings"
	"testing"

	"mpcrm/internal/control"
	"mpcrm/internal/protocol"
	"mpcrm/resources"
)

func testCatalog(t *testing.T, data []byte) *protocol.Catalog {
	t.Helper()
	catalog, err := protocol.Load(data)
	if err != nil {
		t.Fatal(err)
	}
	return catalog
}

func TestHelpAndFlagGrammar(t *testing.T) {
	c := testCatalog(t, resources.Protocol())
	for _, args := range [][]string{nil, {"--help"}, {"-h"}, {"help"}, {"help", "echo"}, {"echo", "-h"}, {"echo", "--help"}} {
		in, err := Parse(c, args)
		if err != nil || !in.Help {
			t.Errorf("%q: help=%t, err=%v", args, in.Help, err)
		}
	}
	for _, args := range [][]string{{"help", "missing"}, {"echo", "--bad", "--help"}, {"echo", "--text"}, {"echo", "-t", "a", "--text=b"}, {"start", "-d", "false"}, {"start", "-dh"}, {"start", "--output", "text"}, {"--output", "ndjson", "start"}, {"echo", "-n", "1e1", "-h"}, {"--output", "invalid", "-h"}} {
		if _, err := Parse(c, args); err == nil {
			t.Errorf("accepted %q", args)
		}
	}
	for _, value := range []string{"--help", "--a=b", "", "a\n{b}"} {
		in, err := Parse(c, []string{"echo", "-t", value})
		if err != nil || in.Help || in.Params["text"] != value {
			t.Errorf("lost %q: %#v %v", value, in, err)
		}
	}
	in, err := Parse(c, []string{"start", "-d=false"})
	if err != nil || in.Params["detach"] != false {
		t.Fatal(in, err)
	}
}

func TestCatalogChangesCLIWithoutChangingHandler(t *testing.T) {
	var source map[string]any
	if err := json.Unmarshal(resources.Protocol(), &source); err != nil {
		t.Fatal(err)
	}
	cmd := source["commands"].(map[string]any)["echo"].(map[string]any)
	fields := cmd["params"].(map[string]any)
	textField := fields["text"].(map[string]any)
	delete(textField, "required")
	textField["default"] = "default {text}"
	flag := textField["cli"].(map[string]any)
	flag["flags"] = []string{"--payload"}
	flag["description"] = "Payload for this invocation"
	raw, err := json.Marshal(source)
	if err != nil {
		t.Fatal(err)
	}
	c := testCatalog(t, raw)
	in, err := Parse(c, []string{"echo"})
	if err != nil || in.Params["text"] != "default {text}" {
		t.Fatal(in, err)
	}
	if _, err := Parse(c, []string{"echo", "-t", "old"}); err == nil {
		t.Fatal("obsolete alias accepted")
	}
	in, err = Parse(c, []string{"echo", "--payload=hello"})
	if err != nil || in.Params["text"] != "hello" {
		t.Fatal(in, err)
	}
	help := Help(c, "echo")
	for _, part := range []string{"--payload", "Payload for this invocation", "default {text}", "item", "count", "10000"} {
		if !strings.Contains(help, part) {
			t.Fatalf("missing %q in help:\n%s", part, help)
		}
	}
}

func TestRenderUsesEventTemplateAndPreservesWireValues(t *testing.T) {
	raw := resources.Protocol()
	var source map[string]any
	if err := json.Unmarshal(raw, &source); err != nil {
		t.Fatal(err)
	}
	echo := source["commands"].(map[string]any)["echo"].(map[string]any)
	echo["events"].(map[string]any)["item"].(map[string]any)["text"] = "[{index}] {text}"
	raw, err := json.Marshal(source)
	if err != nil {
		t.Fatal(err)
	}
	catalog := testCatalog(t, raw)
	cmd, _ := catalog.Command("echo")
	value := "line 1\nline 2 with {index} and 'quotes'"
	event := control.Event{Type: "event", Event: "item", Data: map[string]any{"index": int64(1), "text": value}}
	var output strings.Builder
	if err := Render(&output, "text", cmd)(event); err != nil {
		t.Fatal(err)
	}
	if got := output.String(); got != "[1] "+value+"\n" {
		t.Fatalf("rendered %q", got)
	}
	output.Reset()
	if err := Render(&output, "ndjson", cmd)(event); err != nil {
		t.Fatal(err)
	}
	var wire struct {
		Type, Event string
		Data        struct {
			Text  string
			Index int
		}
	}
	if err := json.Unmarshal([]byte(output.String()), &wire); err != nil {
		t.Fatal(err)
	}
	if strings.Count(output.String(), "\n") != 1 || wire.Type != "event" || wire.Event != "item" || wire.Data.Text != value || wire.Data.Index != 1 {
		t.Fatal(output.String())
	}
}
