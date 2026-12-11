package cli

import (
	"strings"
	"testing"
)

func TestHelpAndFlagGrammar(t *testing.T) {
	c := newCommands()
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
	c := newCommands()
	// Change one declaration in this process only. Parser and help must agree.
	spec, _ := c.Command("echo")
	c.entries["echo"] = &spec
	fields := spec.Params
	text := fields["text"]
	text.Required = false
	text.Default = "default {text}"
	text.CLI.Flags = []string{"--payload"}
	text.CLI.Description = "Payload for this invocation"
	fields["text"] = text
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

func TestHelpCommandDescribesItself(t *testing.T) {
	c := newCommands()
	for _, args := range [][]string{{"help", "help"}, {"help", "--help"}, {"help", "-h"}} {
		in, err := Parse(c, args)
		if err != nil || !in.Help || in.Command != "help" {
			t.Fatalf("%v: %+v %v", args, in, err)
		}
		page := Help(c, in.Command)
		for _, text := range []string{"help [COMMAND]", "mpcrm help echo"} {
			if !strings.Contains(page, text) {
				t.Fatalf("missing %q: %s", text, page)
			}
		}
	}
	if strings.Count(Help(c, ""), "help [COMMAND]") != 1 {
		t.Fatalf("duplicate or missing help command: %s", Help(c, ""))
	}
}

func TestHelpFlagUsesTheRegisteredAliasesAndDescription(t *testing.T) {
	c := newCommands()
	c.helpFlag = FlagSpec{Flags: []string{"-?", "--usage"}, Description: "Read command usage"}
	for _, args := range [][]string{{"--usage"}, {"echo", "-?"}, {"help", "--usage"}} {
		in, err := Parse(c, args)
		if err != nil || !in.Help {
			t.Fatalf("%q: %#v %v", args, in, err)
		}
	}
	if _, err := Parse(c, []string{"--help"}); err == nil {
		t.Fatal("obsolete help alias still recognized")
	}
	for _, name := range []string{"", "echo", "help"} {
		page := Help(c, name)
		if strings.Count(page, "-?, --usage  Read command usage") != 1 || strings.Contains(page, "-h, --help") {
			t.Fatalf("%q: %s", name, page)
		}
	}
}
