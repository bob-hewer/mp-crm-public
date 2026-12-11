package instance

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/resources"
)

func TestManualChangeRecoversOnlyInvalidSettingFromCommittedRevision(t *testing.T) {
	dir, state := t.TempDir(), filepath.Join(t.TempDir(), "state")
	objects := filepath.Join(dir, "definition", "objects")
	if err := os.MkdirAll(objects, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(objects, "Invoice.json")
	write := func(raw string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(raw), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(`{"fields":{"note":{"type":"short_text","settings":{"label":"old","required":true}}}}`)
	var accepted *metadata.Catalog
	var reject bool
	start := func() *publication.Service {
		return publication.New(resources.Factory(), NewFiles(dir, state), publication.Acceptance{
			Current: func(context.Context) (string, error) {
				if accepted == nil {
					return "", nil
				}
				return accepted.Digest(), nil
			},
			SourceFiles: func(context.Context) (string, map[string][]byte, error) {
				if accepted == nil {
					return "", nil, nil
				}
				return accepted.Digest(), accepted.SourceFiles(), nil
			},
			Apply: func(_ context.Context, c *metadata.Catalog, _ bool, _ string) error {
				if reject {
					return errors.New("publication rejected")
				}
				accepted = c
				return nil
			},
		}, nil)
	}
	svc := start()
	if err := svc.Publish(t.Context()); err != nil {
		t.Fatal(err)
	}
	check := func(revision int, label string) {
		t.Helper()
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var file struct {
			RevisionVersion, FormatVersion int
			Fields                         map[string]struct {
				Settings struct {
					Label    string
					Required bool
				}
			}
		}
		if err = json.Unmarshal(raw, &file); err != nil || file.RevisionVersion != revision || file.FormatVersion != 1 || file.Fields["note"].Settings.Label != label || !file.Fields["note"].Settings.Required {
			t.Fatalf("file %s, error %v", raw, err)
		}
	}
	check(1, "old")
	write(`{"fields":{"note":{"type":"short_text","settings":{"label":"new","required":[]}}}}`)
	svc = start()
	reject = true
	if err := svc.Publish(t.Context()); err == nil {
		t.Fatal("failed transaction was accepted")
	}
	reject = false
	if err := svc.Publish(t.Context()); err != nil {
		t.Fatal(err)
	}
	check(2, "new")
	write("{broken")
	if err := start().Publish(t.Context()); err != nil {
		t.Fatal(err)
	}
	check(2, "new")
}
