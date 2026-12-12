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

func TestGroupIdentitySurvivesReorderAndRestart(t *testing.T) {
	dir, state := t.TempDir(), filepath.Join(t.TempDir(), "state")
	const file = "definition/objects/Lead.json"
	path := filepath.Join(dir, file)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	old := []byte(`{"FormatVersion":1,"RevisionVersion":7,"fields":{"mail":{"type":"email"},"phone":{"type":"phone"}},"settings":{"indexes":{"fields":[{"field":"mail","unique":true}],"groups":[{"fields":["mail","phone"],"unique":true},{"fields":["name","mail"],"unique":true}]}}}`)
	if err := os.WriteFile(path, old, 0600); err != nil {
		t.Fatal(err)
	}
	var digest string
	var acceptedFiles map[string][]byte
	reject := true
	start := func() *publication.Service {
		return publication.New(resources.Factory(), NewFiles(dir, state), publication.Acceptance{
			Current:     func(context.Context) (string, error) { return digest, nil },
			SourceFiles: func(context.Context) (string, map[string][]byte, error) { return digest, acceptedFiles, nil },
			Apply: func(_ context.Context, c *metadata.Catalog, _ bool, expected string) error {
				if expected != digest {
					t.Fatal("lost publication precondition", expected, digest)
				}
				if reject {
					return errors.New("publication rejected")
				}
				digest = c.Digest()
				acceptedFiles = c.SourceFiles()
				return nil
			},
		}, nil)
	}
	if err := start().Publish(t.Context()); err == nil {
		t.Fatal("publication unexpectedly succeeded")
	}
	if stored, err := os.ReadFile(path); err != nil || string(stored) != string(old) {
		t.Fatal("rewrite before acceptance", string(stored), err)
	}
	reject = false
	svc := start()
	if err := svc.Publish(t.Context()); err != nil {
		t.Fatal(err)
	}
	c := svc.Snapshot()
	if !c.IsUnique("Lead", "mail") || c.IndexPath("Lead", []string{"mail", "phone"}) != "/settings/indexes/groups/0" {
		t.Fatal(c.Indexes("Lead"))
	}
	body, _, _, err := metadata.DecodeSourceFile(file, old)
	if err != nil {
		t.Fatal(err)
	}
	indexes := c.Indexes("Lead")
	contacts, named := indexes.Groups[0].ID, indexes.Groups[1].ID
	if contacts < 1 || named < 1 || contacts == named {
		t.Fatal(indexes)
	}
	var normalized struct {
		Settings struct{ Indexes metadata.ObjectIndexes }
	}
	if err := json.Unmarshal(acceptedFiles[file], &normalized); err != nil || len(normalized.Settings.Indexes.Groups) != 2 || normalized.Settings.Indexes.Groups[0].ID != contacts || normalized.Settings.Indexes.Groups[1].ID != named {
		t.Fatal("IDs missing from source", err)
	}
	normalizedBytes := string(acceptedFiles[file])
	if err := svc.Publish(t.Context()); err != nil || normalizedBytes != string(acceptedFiles[file]) {
		t.Fatal("normalization changed on repeat", err)
	}
	forged := c.Indexes("Lead")
	forged.Groups[0].ID = 1
	for forged.Groups[0].ID == contacts || forged.Groups[0].ID == named {
		forged.Groups[0].ID++
	}
	body["settings"] = map[string]any{"indexes": forged}
	submitted, _ := json.Marshal(body)
	_, err = svc.Submit(t.Context(), digest, map[string]json.RawMessage{"Lead": submitted})
	if issue, ok := metadata.ObjectChangeIssue(err); !ok || issue.Path != "/settings/indexes/groups/0/id" || issue.Code != "invalid_index_group_id" || normalizedBytes != string(acceptedFiles[file]) {
		t.Fatal("accepted forged group ID", issue, err)
	}

	indexes.Fields = []metadata.FieldIndex{{Field: "phone", Unique: true}}
	indexes.Groups[0], indexes.Groups[1] = indexes.Groups[1], indexes.Groups[0]
	indexes.Groups[0].Fields = []string{"name", "phone"}
	body["settings"] = map[string]any{"indexes": indexes}
	edited, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Submit(t.Context(), digest, map[string]json.RawMessage{"Lead": edited}); err != nil {
		t.Fatal(err)
	}
	accepted := digest
	svc = start()
	if err := svc.Publish(t.Context()); err != nil || digest != accepted {
		t.Fatal("restart changed digest", err)
	}
	got := svc.Snapshot().Indexes("Lead")
	if len(got.Groups) != 2 || got.Groups[0].ID != named || got.Groups[1].ID != contacts || svc.Snapshot().IndexPath("Lead", []string{"mail", "phone"}) != "/settings/indexes/groups/1" {
		t.Fatal(got)
	}
	protected := map[string]json.RawMessage{"User": json.RawMessage(`{"settings":{"indexes":{"fields":[]}}}`), "Role": json.RawMessage(`{"settings":{"indexes":{"fields":[{"field":"key","unique":false}]}}}`)}
	if _, err := svc.Submit(t.Context(), digest, protected); err != nil && !errors.Is(err, metadata.ErrChangeForbidden) {
		t.Fatal(err)
	}
	if !svc.Snapshot().IsUnique("User", "login") || !svc.Snapshot().IsUnique("Role", "key") {
		t.Fatal("manager removed protected key")
	}
	if svc.Snapshot().IsUnique("Lead", "mail") || !svc.Snapshot().IsUnique("Lead", "phone") {
		t.Fatal("old uniqueness retained", svc.Snapshot().Indexes("Lead"))
	}
}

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
