package instance

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/resources"
)

// The old source stays intact until a normal publication commits. A later
// manager save must replace the migrated keys, not overlay the old switches.
func TestLegacyIndexesMigrateOnceAndCanBeEdited(t *testing.T) {
	dir, state := t.TempDir(), filepath.Join(t.TempDir(), "state")
	const file = "definition/objects/Lead.json"
	path := filepath.Join(dir, file)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	old := []byte(`{"FormatVersion":1,"RevisionVersion":7,"fields":{"mail":{"type":"email","settings":{"unique":true}},"phone":{"type":"phone"}},"settings":{"duplicateFields":["phone"],"uniqueSets":[["mail","phone"]]}}`)
	if err := os.WriteFile(path, old, 0600); err != nil {
		t.Fatal(err)
	}
	catalog, err := metadata.Load(resources.Factory(), os.DirFS(dir))
	if err != nil {
		t.Fatal(err)
	}
	defs := catalog.Definitions()
	obj := defs.Objects["Lead"]
	delete(obj.Settings, "indexes")
	obj.Settings["duplicateFields"] = json.RawMessage(`["phone"]`)
	obj.Settings["uniqueSets"] = json.RawMessage(`[["mail","phone"]]`)
	obj.Fields["mail"] = metadata.Field{Type: "email", Settings: map[string]json.RawMessage{"unique": json.RawMessage("true")}}
	grants := defs.Protection["objects/Lead"].Settings
	grants["/settings/uniqueSets"] = grants["/settings/indexes"]
	grants["/settings/duplicateFields"] = grants["/settings/indexes"]
	delete(grants, "/settings/indexes")
	receipt, err := json.Marshal(defs)
	if err != nil {
		t.Fatal(err)
	}
	prior, err := metadata.DecodeDefinitions(receipt)
	if err != nil {
		t.Fatal(err)
	}
	recompiled, err := metadata.Compile(prior)
	if err != nil || recompiled.Digest() != catalog.Digest() {
		t.Fatal("receipt differs from file", err)
	}
	acceptedFiles := map[string][]byte{file: old}
	hash := sha256.Sum256(receipt)
	digest := hex.EncodeToString(hash[:])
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
	if !c.IsUnique("Lead", "mail") || len(c.Indexes("Lead")) != 3 || c.IndexPath("Lead", []string{"mail", "phone"}) != "/settings/indexes/2" {
		t.Fatal(c.Indexes("Lead"))
	}
	migrated := digest
	svc = start()
	if err := svc.Publish(t.Context()); err != nil || migrated != digest {
		t.Fatal("restart changed migrated digest", err)
	}
	stored, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	body, _, revision, err := metadata.DecodeSourceFile(file, stored)
	if err != nil || revision != 8 || string(acceptedFiles[file]) != string(stored) {
		t.Fatal("migrated source", string(stored), err)
	}
	body["settings"] = map[string]any{"indexes": []any{map[string]any{"field": "phone", "unique": true}}}
	edited, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Submit(t.Context(), digest, map[string]json.RawMessage{"Lead": edited}); err != nil {
		t.Fatal(err)
	}
	protected := map[string]json.RawMessage{"User": json.RawMessage(`{"settings":{"indexes":[]}}`), "Role": json.RawMessage(`{"settings":{"indexes":[{"field":"key","unique":false}]}}`)}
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
