package storage

import (
	"context"
	"errors"
	"strings"
	"testing"
)

type testAdapter struct{ kind, called string }

func (a *testAdapter) Type() string { return a.kind }
func (a *testAdapter) Prepare(_ context.Context, c Config) (Config, error) {
	a.called = "prepare"
	return c, nil
}
func (a *testAdapter) Validate(Config) error       { a.called = "validate"; return nil }
func (a *testAdapter) Destination(c Config) string { a.called = "destination"; return c.Root }
func (a *testAdapter) SameCredentialTarget(old, next Config) bool {
	a.called = "rotate"
	return old.Root == next.Root
}
func (a *testAdapter) Probe(context.Context, Config) error { a.called = "probe"; return nil }
func (a *testAdapter) Get(context.Context, Config, string, string, int64) (string, error) {
	a.called = "get"
	return "", nil
}
func (a *testAdapter) Put(context.Context, Config, string, string, int64) error {
	a.called = "put"
	return nil
}

func TestAdapterSelectionAndCredentialIsolation(t *testing.T) {
	first, second := &testAdapter{kind: "first"}, &testAdapter{kind: "second"}
	adapters := NewAdapters(first, second)
	c := Config{Type: "second", Root: "archive"}
	ctx := t.Context()
	if _, err := adapters.Prepare(ctx, c); err != nil || second.called != "prepare" {
		t.Fatal(err)
	}
	if err := adapters.Validate(c); err != nil || second.called != "validate" {
		t.Fatal(err)
	}
	if got := adapters.Destination(c); got != "archive" || second.called != "destination" {
		t.Fatal(got)
	}
	if !adapters.SameCredentialTarget(c, c) || second.called != "rotate" {
		t.Fatal("did not check provider identity")
	}
	if adapters.SameCredentialTarget(c, Config{Type: "first", Root: c.Root}) {
		t.Fatal("retargeted credentials across providers")
	}
	if err := adapters.Put(ctx, c, "key", "path", 20); err != nil || second.called != "put" {
		t.Fatal(err)
	}
	if _, err := adapters.Get(ctx, c, "key", "path", 20); err != nil || second.called != "get" {
		t.Fatal(err)
	}
	if err := adapters.Probe(ctx, c); err != nil || second.called != "probe" || first.called != "" {
		t.Fatal(err)
	}
	unknown := Config{Type: "missing"}
	if _, err := adapters.Prepare(ctx, unknown); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	if err := adapters.Validate(unknown); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	if err := adapters.Put(ctx, unknown, "key", "path", 20); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	if _, err := adapters.Get(ctx, unknown, "key", "path", 20); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	if err := adapters.Probe(ctx, unknown); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	if adapters.Destination(unknown) != "" || adapters.SameCredentialTarget(unknown, unknown) {
		t.Fatal("unknown provider has a destination")
	}
}
func TestDuplicateAdapterTypesRejectedAtAssembly(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Fatal("duplicate provider type silently replaced")
		}
	}()
	NewAdapters(&testAdapter{kind: "disk"}, &testAdapter{kind: "disk"})
}

func TestFolderNameIsOneComponent(t *testing.T) {
	for _, name := range []string{"", "..", ".", "  ", "a/b", "a\\b", "a\n", "\xff", strings.Repeat("a", 256)} {
		if ValidFolderName(name) {
			t.Errorf("accepted %q", name)
		}
	}
	if !ValidFolderName("Отчёты 2026") {
		t.Fatal("rejected folder name")
	}
	adapter := NewAdapters(&testAdapter{kind: "local"})
	if _, err := adapter.ListFolders(t.Context(), Config{Type: "local"}, "", ""); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
}
