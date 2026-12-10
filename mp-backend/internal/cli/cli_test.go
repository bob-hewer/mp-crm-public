package cli

import (
	"encoding/json"
	"strings"
	"testing"

	"mpcrm/resources"
)

func testCatalog(t *testing.T, data []byte) *Catalog {
	t.Helper()
	catalog, err := Load(data)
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
	for _, part := range []string{"--payload", "Payload for this invocation", "default {text}", "count", "10000"} {
		if !strings.Contains(help, part) {
			t.Fatalf("missing %q in help:\n%s", part, help)
		}
	}
}
