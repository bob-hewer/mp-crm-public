package metadata

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/spf13/cobra"
	"mpcrm/internal/cli"
	"mpcrm/internal/core/metadata"
)

func TestPublishCatalogOnlyInstallsAcceptedDefinitions(t *testing.T) {
	dir := t.TempDir()
	state := t.TempDir()
	var mayCreate []bool
	var fail bool
	var accepted string
	store := func(_ context.Context, c *metadata.Catalog, firstAllowed bool, _ string) error {
		mayCreate = append(mayCreate, firstAllowed)
		if fail {
			return errors.New("db rejected migration")
		}
		accepted = c.Digest()
		return nil
	}
	svc := NewService(dir, state, store, func(context.Context) (string, error) { return accepted, nil })
	if err := svc.Publish(t.Context()); err != nil {
		t.Fatal(err)
	}
	first := svc.active.Load()
	if first == nil {
		t.Fatal("no active catalog")
	}
	if err := os.MkdirAll(filepath.Join(dir, "definition", "objects"), 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "definition", "objects", "Invoice.json")
	if err := os.WriteFile(path, []byte(`{"fields":{"name":{"type":"short_text"}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	fail = true
	if err := svc.Publish(t.Context()); err == nil || svc.active.Load() != first {
		t.Fatal("rejected publication replaced active model", err)
	}
	fail = false
	if err := svc.Publish(t.Context()); err != nil || svc.active.Load().Digest() == first.Digest() {
		t.Fatal("new model did not activate", err)
	}
	if len(mayCreate) != 3 || !mayCreate[0] || mayCreate[1] || mayCreate[2] {
		t.Fatalf("unexpected bootstrap permissions: %v", mayCreate)
	}
	restarted := NewService(dir, state, store, nil)
	if err := restarted.Publish(t.Context()); err != nil || mayCreate[3] {
		t.Fatal("restart forgot installed state", err)
	}
	if err := os.WriteFile(path, []byte(`{}`+"broken"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := svc.Publish(t.Context()); err == nil || len(mayCreate) != 4 {
		t.Fatal("malformed file reached storage", err)
	}
}
func TestExplicitCustomDirMustExist(t *testing.T) {
	svc := NewService(filepath.Join(t.TempDir(), "missing"), t.TempDir(), nil, nil)
	if err := svc.Publish(t.Context()); err == nil {
		t.Fatal("invalid override path silently ignored")
	}
}

// The second commit completes before the first command writes either response frame.
func TestApplyCommandReportsItsOwnPublication(t *testing.T) {
	source := t.TempDir()
	var committed []string
	svc := NewService(source, t.TempDir(), func(_ context.Context, c *metadata.Catalog, _ bool, _ string) error {
		committed = append(committed, c.Digest())
		return nil
	}, nil)
	publish := func(ctx context.Context) (*metadata.Catalog, error) {
		first, err := svc.publishCatalog(ctx)
		if err != nil {
			return nil, err
		}
		dir := filepath.Join(source, "definition", "objects")
		if err := os.MkdirAll(dir, 0700); err != nil {
			return nil, err
		}
		if err := os.WriteFile(filepath.Join(dir, "Note.json"), []byte(`{}`), 0600); err != nil {
			return nil, err
		}
		return first, svc.Publish(ctx)
	}
	run := func(ctx context.Context, r cli.Request, out, diag io.Writer) error {
		return cli.RunRemote(ctx, r.Args, out, diag, []*cobra.Command{catalogCommands(svc.active.Load, publish)})
	}
	request := httptest.NewRequest("POST", "/command", strings.NewReader(fmt.Sprintf(`{"version":%d,"args":["metadata","apply"],"cwd":"/"}`, cli.Version)))
	request.Header.Set("Content-Type", "application/json")
	response := catalogCommandRecorder{httptest.NewRecorder()}
	cli.NewHTTPServer(run, nil, nil).Handler.ServeHTTP(response, request)
	if len(committed) != 2 || committed[0] == committed[1] || committed[1] != svc.active.Load().Digest() {
		t.Fatal("expected two distinct commits", committed, response.Body.String())
	}
	var stdout, result cli.Frame
	frames := json.NewDecoder(response.Body)
	if err := frames.Decode(&stdout); err != nil {
		t.Fatal(err)
	}
	if err := frames.Decode(&result); err != nil {
		t.Fatal(err)
	}
	data, _ := result.Data.(map[string]any)
	if stdout.Type != "output" || stdout.Text != committed[0]+"\n" || result.Type != "result" || result.ExitCode != 0 || data["revision"] != committed[0] {
		t.Fatalf("first apply returned another revision: output=%+v result=%+v commits=%v", stdout, result, committed)
	}
}

type catalogCommandRecorder struct{ *httptest.ResponseRecorder }

func (catalogCommandRecorder) SetReadDeadline(time.Time) error  { return nil }
func (catalogCommandRecorder) SetWriteDeadline(time.Time) error { return nil }
