package instance

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/schema"
	testmetadata "mpcrm/internal/testutil/metadata"
	"mpcrm/resources"
)

func TestPublishCatalogOnlyInstallsAcceptedDefinitions(t *testing.T) {
	dir := t.TempDir()
	state := filepath.Join(t.TempDir(), "state")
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
	svc := newTestService(dir, state, store, func(context.Context) (string, error) { return accepted, nil })
	if err := svc.Publish(t.Context()); err != nil {
		t.Fatal(err)
	}
	first := svc.Snapshot()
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
	if err := svc.Publish(t.Context()); err == nil || svc.Snapshot() != first {
		t.Fatal("rejected publication replaced active model", err)
	}
	fail = false
	if err := svc.Publish(t.Context()); err != nil || svc.Snapshot().Digest() == first.Digest() {
		t.Fatal("new model did not activate", err)
	}
	if len(mayCreate) != 3 || !mayCreate[0] || mayCreate[1] || mayCreate[2] {
		t.Fatalf("unexpected bootstrap permissions: %v", mayCreate)
	}
	restarted := newTestService(dir, state, store, nil)
	if err := restarted.Publish(t.Context()); err != nil || mayCreate[3] {
		t.Fatal("restart forgot installed state", err)
	}
	published, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	testmetadata.AssertSource(t, published, 1, []byte(`{"fields":{"name":{"type":"short_text"}}}`))
	last := svc.Snapshot().Digest()
	if err := os.WriteFile(path, []byte(`{}`+"broken"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := svc.Publish(t.Context()); err != nil || len(mayCreate) != 5 || svc.Snapshot().Digest() != last {
		t.Fatal("failed to restore malformed source from accepted publication", err)
	}
	if raw, err := os.ReadFile(path); err != nil || !bytes.Equal(raw, published) {
		t.Fatalf("recovered source changed: %s (%v)", raw, err)
	}
	// A new file has no accepted preimage to repair it from.
	unknown := filepath.Join(filepath.Dir(path), "Unknown.json")
	if err := os.WriteFile(unknown, []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := svc.Publish(t.Context()); err == nil || len(mayCreate) != 5 || svc.Snapshot().Digest() != last {
		t.Fatal("malformed new file reached storage", err)
	}
}
func TestExplicitCustomDirMustExist(t *testing.T) {
	svc := newTestService(filepath.Join(t.TempDir(), "missing"), t.TempDir(), nil, nil)
	if err := svc.Publish(t.Context()); err == nil {
		t.Fatal("invalid override path silently ignored")
	}
}

func newTestService(dir, state string, apply func(context.Context, *metadata.Catalog, bool, string) error, current func(context.Context) (string, error)) *publication.Service {
	return publication.New(resources.Factory(), NewFiles(dir, state), publication.Acceptance{Apply: apply, Current: current}, nil)
}

func TestPublishMovesEmbeddedCatalogWithItsConsumers(t *testing.T) {
	ctx := t.Context()
	f := newSubmitRecoveryFixture(t)
	const id = "3b28cd81-8342-4507-826c-df714200aa2a"
	const owner = "definition/objects/Lead.json"
	const list = "definition/catalogs/" + id + ".json"
	const choices = `[{"key":"two","label":"Second","active":false,"color":"#334455"},"one"]`
	const field = `"fields":{"choice":{"type":"enum","settings":{"optionSource":{"kind":"catalog","catalogId":"` + id + `"}}}`
	const extra = `,"extra":{"type":"multi_enum","settings":{"label":"Extra","allowCustomOptions":true,`
	inline := metadata.FieldCatalogID("Lead", "extra")
	before := []byte(`{"FormatVersion":1,"RevisionVersion":4,"settings":{"label":"Lead","optionCatalogs":{"` + id + `":` + choices + `}},` + field + extra + `"options":` + choices + `}}}}`)
	files := f.service.Snapshot().SourceFiles()
	files[owner] = before
	path := filepath.Join(f.files.directory, owner)
	if err := os.WriteFile(path, before, 0660); err != nil {
		t.Fatal(err)
	}
	reject := true
	f.db.SourceFiles = func(context.Context) (string, map[string][]byte, error) { return f.accepted, files, nil }
	f.db.Verify = func(context.Context, *metadata.Catalog) error { return nil }
	f.db.Apply = func(_ context.Context, c *metadata.Catalog, install bool, expected string) error {
		if install || expected != f.accepted {
			t.Fatal("lost migration precondition")
		}
		// The receipt can predate both factory and installation catalogs.
		// Reconstruct the prior layout from the same authorized fields.
		old := c.Definitions()
		lead := old.Objects["Lead"]
		lead.Settings["optionCatalogs"] = json.RawMessage(`{"` + id + `":` + choices + `}`)
		delete(old.OptionCatalogs, id)
		for object, obj := range old.Objects {
			for key, field := range obj.Fields {
				catalog := c.OptionSource(object, key)
				if catalog != inline && !c.IsFactoryCatalog(catalog) {
					continue
				}
				delete(field.Settings, "optionSource")
				field.Settings["options"] = old.OptionCatalogs[catalog].Options
				delete(old.OptionCatalogs, catalog)
			}
		}
		prior, err := json.Marshal(old)
		if err != nil {
			t.Fatal(err)
		}
		proposed, err := json.Marshal(c.Definitions())
		if err != nil {
			t.Fatal(err)
		}
		if err = schema.CheckTransition(prior, proposed); err != nil {
			t.Fatal("incompatible catalog source migration", err)
		}
		if reject {
			return metadata.ErrInvalidChange
		}
		files, f.accepted = c.SourceFiles(), c.Digest()
		return nil
	}
	start := func() *publication.Service { return publication.New(resources.Factory(), f.files, f.db, nil) }
	if err := start().LoadAccepted(ctx); !errors.Is(err, publication.ErrMigrationRequired) {
		t.Fatal("expected a pending migration", err)
	}
	if err := start().Publish(ctx); !errors.Is(err, metadata.ErrInvalidChange) {
		t.Fatal("expected a rejected migration", err)
	}
	if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, before) {
		t.Fatal("rejected migration rewrote the object", err)
	}
	if _, err := os.Stat(filepath.Join(f.files.directory, list)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("uncommitted catalog became visible", err)
	}
	reject = false
	if err := start().Publish(ctx); err != nil {
		t.Fatal(err)
	}
	testmetadata.AssertSource(t, files[owner], 5, []byte(`{"settings":{"label":"Lead"},`+field+extra+`"optionSource":{"kind":"catalog","catalogId":"`+inline+`"}}}}}`))
	testmetadata.AssertSource(t, files[list], 1, []byte(`{"key":"leadChoice","name":"Lead · choice","options":`+choices+`}`))
	testmetadata.AssertSource(t, files[metadata.CatalogDirectory+"/"+inline+".json"], 1, []byte(`{"key":"leadExtra","name":"Lead · Extra","options":`+choices+`}`))
	restarted := start()
	if err := restarted.LoadAccepted(ctx); err != nil {
		t.Fatal(err)
	}
	got, _, ok := restarted.Snapshot().RecordField("Lead", "choice")
	if !ok || !bytes.Equal(got.Settings["options"], restarted.Snapshot().Definitions().OptionCatalogs[id].Options) {
		t.Fatal("field lost its catalog on restart")
	}
}

func TestLoadAcceptedIsReadOnly(t *testing.T) {
	ctx := t.Context()
	dir, state := t.TempDir(), filepath.Join(t.TempDir(), "state")
	var digest string
	var files map[string][]byte
	var checked, applied, prepared int
	blocked := errors.New("publication cannot be verified")
	var failure error
	db := publication.Acceptance{
		Current:     func(context.Context) (string, error) { return digest, nil },
		SourceFiles: func(context.Context) (string, map[string][]byte, error) { return digest, files, nil },
		Apply: func(_ context.Context, c *metadata.Catalog, _ bool, _ string) error {
			applied++
			digest, files = c.Digest(), c.SourceFiles()
			return nil
		},
		Verify: func(_ context.Context, c *metadata.Catalog) error {
			checked++
			if c.Digest() != digest {
				return publication.ErrMigrationRequired
			}
			return failure
		},
	}
	start := func() *publication.Service {
		return publication.New(resources.Factory(), NewFiles(dir, state), db, func(*metadata.Catalog) { prepared++ })
	}
	requirePending := func() {
		t.Helper()
		svc := start()
		if err := svc.LoadAccepted(ctx); !errors.Is(err, publication.ErrMigrationRequired) || svc.Snapshot() != nil {
			t.Fatalf("unapplied changes: %v", err)
		}
	}
	requirePending()
	if _, err := os.Stat(state); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("status created state: %v", err)
	}
	if err := start().Publish(ctx); err != nil {
		t.Fatal(err)
	}
	restarted := start()
	if err := restarted.LoadAccepted(ctx); err != nil || restarted.Snapshot() == nil || restarted.Snapshot().Digest() != digest || checked != 1 || prepared != 2 {
		t.Fatal(err, checked, prepared)
	}
	failure = blocked
	if err := start().LoadAccepted(ctx); !errors.Is(err, blocked) {
		t.Fatal(err)
	}
	failure = nil
	original := digest
	digest = ""
	if err := start().LoadAccepted(ctx); err == nil || errors.Is(err, publication.ErrMigrationRequired) {
		t.Fatal("lost schema reported as a new installation", err)
	}
	digest = original
	db.PendingRoleKeys = func(context.Context) (map[string]string, error) { return map[string]string{"newRole": "id"}, nil }
	requirePending()
	db.PendingRoleKeys = nil
	docs := map[string]json.RawMessage{"Lead": json.RawMessage(`{"fields":{}}`)}
	if err := stageObjectSave(dir, state, digest, newSaveRevision, docs); err != nil {
		t.Fatal(err)
	}
	requirePending()
	if pending, err := hasObjectSave(state); err != nil || !pending {
		t.Fatal("read-only startup consumed a journal", err)
	}
	if err := NewFiles(dir, state).Recover(digest); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "definition", "objects", "Example.json")
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(`{"fields":{}}`), 0600); err != nil {
		t.Fatal(err)
	}
	requirePending()
	if err := os.WriteFile(path, []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := start().LoadAccepted(ctx); err == nil || errors.Is(err, publication.ErrMigrationRequired) {
		t.Fatal("invalid source should fail verification", err)
	}
	if b, err := os.ReadFile(path); err != nil || string(b) != "{" || applied != 1 || prepared != 2 {
		t.Fatal("validation mutated sources or application", string(b), err, applied, prepared)
	}
}

func TestCreationUpgradeReportsOnlyAcceptedChangesOnce(t *testing.T) {
	f := newSubmitRecoveryFixture(t)
	const file = "definition/objects/Lead.json"
	old := []byte(`{"FormatVersion":1,"RevisionVersion":4,"settings":{"allowManualCreate":false},"fields":{"contact":{"type":"parent","settings":{"allowCreate":true,"disabledCreateTargets":["Lead"]}}},"relations":{"contact":{"targets":["User","Lead"]}}}`)
	files := f.service.Snapshot().SourceFiles()
	files[file] = old
	if err := os.WriteFile(filepath.Join(f.files.directory, file), old, 0660); err != nil {
		t.Fatal(err)
	}
	reject := true
	f.db.SourceFiles = func(context.Context) (string, map[string][]byte, error) { return f.accepted, files, nil }
	f.db.Verify = func(context.Context, *metadata.Catalog) error { return nil }
	f.db.Apply = func(_ context.Context, c *metadata.Catalog, _ bool, _ string) error {
		if reject {
			return metadata.ErrInvalidChange
		}
		files, f.accepted = c.SourceFiles(), c.Digest()
		return nil
	}
	start := func() *publication.Service { return publication.New(resources.Factory(), f.files, f.db, nil) }
	ctx := t.Context()
	var review []metadata.CreationChange
	report := func(change metadata.CreationChange) { review = append(review, change) }
	if err := start().LoadAccepted(ctx); !errors.Is(err, publication.ErrMigrationRequired) {
		t.Fatal("expected pending migration", err)
	}
	if _, err := start().PublishWithReview(ctx, report); !errors.Is(err, metadata.ErrInvalidChange) || len(review) != 0 {
		t.Fatal("rejected migration", err, review)
	}
	reject = false
	if _, err := start().PublishWithReview(ctx, report); err != nil {
		t.Fatal(err)
	}
	if len(review) != 1 || review[0].Object != "Lead" || review[0].Field != "contact" || len(review[0].Targets) != 1 || review[0].Targets[0] != "Lead" {
		t.Fatal("missing review", review)
	}
	var compact bytes.Buffer
	if err := json.Compact(&compact, files[file]); err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(compact.Bytes(), []byte(`"allowCreateManual":false`)) || !bytes.Contains(compact.Bytes(), []byte(`"allowCreateRelation":true`)) || bytes.Contains(files[file], []byte("disabledCreateTargets")) {
		t.Fatal(string(files[file]))
	}
	if _, err := start().PublishWithReview(ctx, report); err != nil || len(review) != 1 {
		t.Fatal("migration repeated", err, review)
	}
}
