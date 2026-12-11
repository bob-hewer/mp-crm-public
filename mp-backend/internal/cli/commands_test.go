package cli

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"testing"
)

func TestCommandBindsTypedArguments(t *testing.T) {
	c := &CLI{commands: newCommands()}
	server := newServerMode(c, "")
	c.Current = server
	want := EchoArgs{Text: "test", Count: 3, IntervalMs: 100}
	var calls int
	stopped := errors.New("stop after inspecting arguments")
	err := c.Subscribe(EchoCommand, func(_ context.Context, args EchoArgs) error {
		calls++
		if args != want {
			t.Fatalf("received %#v, want %#v", args, want)
		}
		return stopped
	})
	if err != nil {
		t.Fatal(err)
	}
	handler := server.dispatcher.handlers["echo"]
	params := map[string]any{"text": want.Text, "count": want.Count, "intervalMs": want.IntervalMs}
	if err := handler(t.Context(), params); !errors.Is(err, stopped) {
		t.Fatalf("subscriber error lost: %v", err)
	}
	params["count"] = "3"
	if err := handler(t.Context(), params); err == nil {
		t.Fatal("invalid decoded type reached handler")
	}
	if calls != 1 {
		t.Fatalf("handler called %d times", calls)
	}
}

func TestSubscribeRejectsInvalidOrLateHandlers(t *testing.T) {
	c := &CLI{commands: newCommands()}
	server := newServerMode(c, "")
	c.Current = server
	status := func(context.Context, StatusArgs) error { return nil }
	for _, command := range []Command[StatusArgs]{
		NewCommand("unavailable", CommandSpec{Execution: "remote"}, noFlags[StatusArgs]),
		NewCommand("start", CommandSpec{Execution: "remote"}, noFlags[StatusArgs]),
		NewCommand("echo", CommandSpec{Execution: "remote"}, noFlags[StatusArgs]), // Wrong declaration for the registered EchoArgs command.
		NewCommand[StatusArgs]("status", CommandSpec{Execution: "remote"}, nil),
	} {
		if err := c.Subscribe(command, status); err == nil {
			t.Fatalf("accepted invalid command %q", command.name)
		}
	}
	if err := c.Subscribe(Status, nil); err == nil {
		t.Fatal("accepted nil handler")
	}
	if err := c.Subscribe(Status, status); err != nil {
		t.Fatal(err)
	}
	if err := c.Subscribe(Status, status); err == nil {
		t.Fatal("accepted duplicate subscriber")
	}
	if err := server.dispatcher.prepare(t.Context()); err == nil {
		t.Fatal("prepared incomplete command registry")
	}
	if err := c.Subscribe(Shutdown, func(context.Context, ShutdownArgs) error { return nil }); err != nil {
		t.Fatal(err)
	}
	if err := c.Subscribe(EchoCommand, server.echo); err != nil {
		t.Fatal(err)
	}
	if err := server.dispatcher.prepare(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := c.Subscribe(Status, status); err == nil {
		t.Fatal("accepted subscriber after preparation")
	}
	// This subscriber returned nil without End. A caller must see a failure.
	client := newClient(serve(t, server.dispatcher), c.commands)
	err := client.Call(t.Context(), "status", map[string]any{}, nil)
	var failure *CommandError
	if !errors.As(err, &failure) || failure.Code != "INTERNAL_ERROR" {
		t.Errorf("subscriber omitted End: %v", err)
	}
}

func TestEchoProducesStructuredItemsAndEnds(t *testing.T) {
	c, err := New([]string{"--runtime-dir", filepath.Join(t.TempDir(), "runtime"), "start"}, t.Output(), t.Output())
	if err != nil {
		t.Fatal(err)
	}
	d := c.Current.(*Server).dispatcher
	if err := d.prepare(t.Context()); err != nil {
		t.Fatal(err)
	}
	client := newClient(serve(t, d), c.commands)
	text := "a quoted \"name\"\n{index} 🦊"
	params := map[string]any{"text": text, "count": 2, "intervalMs": 0}
	var frames []Event
	if err := client.Call(t.Context(), "echo", params, func(e Event) error { frames = append(frames, e); return nil }); err != nil {
		t.Fatal(err)
	}
	if len(frames) != 3 {
		t.Fatalf("expected two items and a result, got %v", frames)
	}
	for index, want := range []json.Number{"1", "2"} {
		e := frames[index]
		if e.Type != "event" || e.Event != "item" || e.Message != text || e.Data["index"] != want || e.Data["text"] != text {
			t.Errorf("item %d: %+v", index, e)
		}
	}
	terminal := frames[2]
	if terminal.Type != "result" || terminal.OK == nil || !*terminal.OK || terminal.Data["count"] != json.Number("2") || terminal.Message != "Items sent: 2" {
		t.Errorf("terminal: %+v", terminal)
	}
}

func TestNewDeclarationInvokesItsSubscribedHandler(t *testing.T) {
	c, err := New([]string{"--runtime-dir", filepath.Join(t.TempDir(), "runtime"), "start"}, t.Output(), t.Output())
	if err != nil {
		t.Fatal(err)
	}
	command := NewCommand("greet", CommandSpec{
		Execution: "remote", Summary: "Greet a person",
		Params: map[string]Field{"person": {Type: "string", Required: true, CLI: &FlagSpec{Flags: []string{"--person"}}}},
	}, func(params map[string]any) (string, error) { return Value[string](params, "person") })
	c.commands.register(command)
	if err := c.Subscribe(command, func(ctx context.Context, person string) error {
		if err := c.Response(ctx, "Hello, "+person); err != nil {
			return err
		}
		return c.End(ctx, 0)
	}); err != nil {
		t.Fatal(err)
	}
	d := c.Current.(*Server).dispatcher
	if err := d.prepare(t.Context()); err != nil {
		t.Fatal(err)
	}
	in, err := Parse(c.commands, []string{"greet", "--person", "Ada"})
	if err != nil {
		t.Fatal(err)
	}
	var frames []Event
	client := newClient(serve(t, d), c.commands)
	if err := client.Call(t.Context(), in.Command, in.Params, func(e Event) error { frames = append(frames, e); return nil }); err != nil {
		t.Fatal(err)
	}
	if len(frames) != 2 || frames[0].Message != "Hello, Ada" || frames[1].OK == nil || !*frames[1].OK {
		t.Fatalf("greet returned %+v", frames)
	}
}
