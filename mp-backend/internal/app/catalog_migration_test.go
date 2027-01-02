package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"

	"mpcrm/internal/config"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/instance"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/postgres"
	testmetadata "mpcrm/internal/testutil/metadata"
	"mpcrm/resources"
)

func TestCatalogDatabaseRestart(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	conn := pool.Config().ConnConfig
	db, err := postgres.Open(ctx, config.PostgresConfig{User: conn.User, Password: conn.Password, Host: conn.Host, Port: int(conn.Port), Database: conn.Database})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	root, state := t.TempDir(), filepath.Join(t.TempDir(), "state")
	initial := databaseCatalogService(root, state, db)
	if err := initial.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	digest, err := initial.Submit(ctx, initial.Snapshot().Digest(), map[string]json.RawMessage{
		"Parcel":   json.RawMessage(`{"fields":{"nickname":{"type":"short_text"},"street":{"type":"short_text"},"city":{"type":"short_text"}},"settings":{"titleField":"nickname","searchFields":["street","city"]}}`),
		"Shipment": json.RawMessage(`{"fields":{"caption":{"type":"expression","settings":{"expressionTemplate":{"source":"Shipment {name}"}}},"note":{"type":"short_text","settings":{"visible":false,"rules":{"visible":[{"field":"name","op":"isNull"}],"required":[{"field":"name","op":"isNull"}],"editable":[{"field":"name","op":"isNull"}],"validation":{"invalidWhen":[{"field":"name","op":"isNull"}],"message":"Required"}},"descriptionEnabled":false,"description":"Keep\nthis"}}},"settings":{"allowCreateManual":false,"searchFields":[]}}`)})
	if err != nil {
		t.Fatal(err)
	}
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
		t.Fatalf("wrote working metadata to disk: %v, %v", entries, err)
	}
	fresh := databaseCatalogService(filepath.Join(root, "missing"), state, db)
	if err := fresh.LoadAccepted(ctx); err != nil {
		t.Fatal(err)
	}
	if fresh.Snapshot().ObjectType("Contact") != metadata.ContactObject || !fresh.Snapshot().InstanceObject("Contact") {
		t.Fatal("missing editable contact directory after restart")
	}
	if fresh.Snapshot().Digest() != digest {
		t.Fatal("stale revision")
	}
	var predicates int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM mpcrm_metadata.properties
		WHERE NOT factory AND path[1:4]=ARRAY['fields','note','settings','rules'] AND jsonb_typeof(structured)='array'`).Scan(&predicates); err != nil || predicates != 4 {
		t.Fatalf("expected four independently stored predicates, got %d (%v)", predicates, err)
	}
	var references int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM mpcrm_metadata.property_references r JOIN mpcrm_metadata.entities e ON e.id=r.field_id WHERE NOT r.factory AND e.key='name' AND r.path[2] IN ('caption','note')`).Scan(&references); err != nil || references != 5 {
		t.Fatal("missing formula or condition bindings", references, err)
	}
	var names []string
	if err := pool.QueryRow(ctx, `SELECT array_agg(e.key ORDER BY r.path[2] DESC,r.position)
	FROM mpcrm_metadata.property_references r JOIN mpcrm_metadata.entities e ON e.id=r.field_id
	JOIN mpcrm_metadata.entities o ON o.id=r.entity_id
	WHERE NOT r.factory AND o.key='Parcel' AND r.path[1]='settings' AND r.path[2] IN ('titleField','searchFields')`).Scan(&names); err != nil || !slices.Equal(names, []string{"nickname", "street", "city"}) {
		t.Fatal("missing ordered object field bindings", names, err)
	}
	accepted := fresh.Snapshot().Layers().Generation
	if accepted == "" || accepted != initial.Snapshot().Layers().Generation {
		t.Fatal("active generation does not identify the committed graph")
	}
	if err = fresh.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	repeated, err := db.CatalogLayers(ctx)
	if err != nil || accepted != repeated.Generation {
		t.Fatal("unchanged migration rewrote an accepted graph", err)
	}
	obj := fresh.Snapshot().Definitions().Objects["Shipment"]
	if string(obj.Settings["allowCreateManual"]) != "false" || string(obj.Settings["searchFields"]) != "[]" || string(obj.Fields["note"].Settings["descriptionEnabled"]) != "false" {
		t.Fatalf("altered explicit values: %+v", obj)
	}
}

func TestMigrationResumesAfterCommitAndCleansVerifiedSources(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	conn := pool.Config().ConnConfig
	root, state := t.TempDir(), t.TempDir()
	for k, v := range map[string]string{"DB_HOST": conn.Host, "DB_NAME": conn.Database, "DB_USER": conn.User, "DB_PORT": strconv.Itoa(int(conn.Port)), "DB_PASSWORD": conn.Password, "METADATA_DIR": root, "STORAGE_DIR": t.TempDir(), "XDG_STATE_HOME": state} {
		t.Setenv(k, v)
	}
	i, err := loadInstallation()
	if err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(root, "definition", "objects", "Shipment.json")
	if err = os.MkdirAll(filepath.Dir(source), 0700); err != nil {
		t.Fatal(err)
	}
	write := func(data string) {
		t.Helper()
		if err := os.WriteFile(source, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	first := filepath.Join(filepath.Dir(source), "Customer.json")
	if err := os.WriteFile(first, []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	write("{broken")
	if err := i.migrate(ctx, io.Discard); err == nil {
		t.Fatal("damaged source installed")
	}
	if b, err := os.ReadFile(source); err != nil || string(b) != "{broken" {
		t.Fatal("failed migration changed input", err)
	}
	const valid = `{"fields":{"note":{"type":"short_text","settings":{"editability":"read_only_after_create","rules":{"editable":[{"field":"name","op":"eq","value":"Lock"}]}}}}}`
	write(valid)
	db, err := postgres.Open(ctx, i.cfg.Postgres)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	// Simulate process exit after commit but before read-only verification.
	loaded, err := i.prepare(ctx, db, true)
	if err != nil {
		t.Fatal(err)
	}
	digest := loaded.catalog.Snapshot().Digest()
	write("changed since verification")
	if err := i.migrate(ctx, io.Discard); err == nil {
		t.Fatal("unverified cleanup accepted a replaced source")
	}
	if b, err := os.ReadFile(source); err != nil || string(b) != "changed since verification" {
		t.Fatal("changed source deleted", err)
	}
	if b, err := os.ReadFile(first); err != nil || string(b) != "{}" {
		t.Fatal("cleanup started before verifying every source", err)
	}
	write(valid)
	sibling := filepath.Join(filepath.Dir(source), "user-file")
	if err = os.WriteFile(sibling, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := i.migrate(ctx, io.Discard); err != nil {
			t.Fatal(err)
		}
		fresh, err := i.prepare(ctx, db, false)
		if err != nil || fresh.catalog.Snapshot().Digest() != digest || loaded.identity != fresh.identity || !bytes.Equal(loaded.hookKey, fresh.hookKey) {
			t.Fatal("changed identity, key or revision on retry", err)
		}
		definitions := fresh.catalog.Snapshot().Definitions()
		note := definitions.Objects["Shipment"].Fields["note"]
		key := definitions.Objects["Role"].Fields["key"]
		if !note.ImmutableOnUpdate() || !key.ImmutableOnUpdate() || bytes.Count(note.Settings["rules"], []byte(metadata.PersistedOperand)) != 1 || !bytes.Contains(note.Settings["rules"], []byte("Lock")) {
			t.Fatalf("creation restriction changed on restart: %+v %+v", note.Settings, key.Settings)
		}
		if _, err := os.Stat(source); !os.IsNotExist(err) {
			t.Fatal("obsolete source retained", err)
		}
		if b, err := os.ReadFile(sibling); err != nil || string(b) != "keep" {
			t.Fatal("unrelated data deleted", err)
		}
	}
}

// Even when the receipt and source values still match, a damaged typed
// binding must stop startup instead of silently changing access.
func TestCatalogRejectsDamagedBindings(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	conn := pool.Config().ConnConfig
	db, err := postgres.Open(ctx, config.PostgresConfig{User: conn.User, Password: conn.Password, Host: conn.Host, Port: int(conn.Port), Database: conn.Database})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	root, state := t.TempDir(), filepath.Join(t.TempDir(), "state")
	initial := databaseCatalogService(root, state, db)
	if err := initial.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	tag, err := pool.Exec(ctx, `UPDATE mpcrm_metadata.properties SET scope='own' WHERE action='read' AND scope='all' AND NOT factory`)
	if err != nil || tag.RowsAffected() == 0 {
		t.Fatal("missing role scopes", err)
	}
	fresh := databaseCatalogService(root, state, db)
	if err := fresh.LoadAccepted(ctx); err == nil || fresh.Snapshot() != nil {
		t.Fatal("damaged binding accepted")
	}
}

func TestUpgradeFactoryProtectionPreservesAllowedChanges(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	conn := pool.Config().ConnConfig
	db, err := postgres.Open(ctx, config.PostgresConfig{User: conn.User, Password: conn.Password, Host: conn.Host, Port: int(conn.Port), Database: conn.Database})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	root, state := t.TempDir(), filepath.Join(t.TempDir(), "state")
	factory, err := metadata.CollectFactory(resources.Factory())
	if err != nil {
		t.Fatal(err)
	}
	service := func() *publication.Service {
		return publication.New(factory, instance.NewFiles(root, state), publication.Acceptance{Layers: db.CatalogLayers, Apply: db.PublishCatalogExpected, RoleKeys: db.RoleKeys, PendingRoleKeys: db.PendingRoleKeys, Current: db.CatalogPublication, SourceFiles: db.CatalogSourceFiles, Verify: db.VerifyCatalog}, db.PrepareRecordModel)
	}
	old := service()
	if err := old.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	const override = `{"settings":{"searchFields":["memo"]},"fields":{"memo":{"type":"short_text","settings":{"label":"Field"}}}}`
	if _, err := old.Submit(ctx, old.Snapshot().Digest(), map[string]json.RawMessage{"Task": json.RawMessage(override)}); err != nil {
		t.Fatal(err)
	}
	if string(old.Snapshot().Definitions().Objects["Task"].Settings["searchFields"]) != `["memo"]` {
		t.Fatal("initial override not applied")
	}
	const path = "protection/objects/Task.json"
	var policy map[string]any
	if err = json.Unmarshal(factory[path], &policy); err != nil {
		t.Fatal(err)
	}
	policy["settings"].(map[string]any)["/settings/searchFields"].(map[string]any)["editable"] = false
	factory[path], err = json.Marshal(policy)
	if err != nil {
		t.Fatal(err)
	}
	if err := service().LoadAccepted(ctx); !errors.Is(err, publication.ErrMigrationRequired) {
		t.Fatal("new factory did not request migration", err)
	}
	if err := service().Publish(ctx); err != nil {
		t.Fatal(err)
	}
	fresh := service()
	if err := fresh.LoadAccepted(ctx); err != nil {
		t.Fatal(err)
	}
	task := fresh.Snapshot().Definitions().Objects["Task"]
	if task.Settings["searchFields"] != nil || string(task.Fields["memo"].Settings["label"]) != `"Field"` {
		t.Fatal("wrong protected or permitted override", task.Settings)
	}
}

// Exercise an installation which already accepted an object, its grants and
// its file receipt. The previous service is confined to building this fixture.
func TestUpgradeAcceptedCatalogIsAtomic(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	conn := pool.Config().ConnConfig
	db, err := postgres.Open(ctx, config.PostgresConfig{User: conn.User, Password: conn.Password, Host: conn.Host, Port: int(conn.Port), Database: conn.Database})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	root, state := t.TempDir(), filepath.Join(t.TempDir(), "state")
	old := publication.New(resources.Factory(), instance.NewFiles(root, state), publication.Acceptance{
		Apply: db.PublishCatalogExpected, Verify: db.VerifyCatalog, RoleKeys: db.RoleKeys, PendingRoleKeys: db.PendingRoleKeys, Current: db.CatalogPublication, SourceFiles: db.CatalogSourceFiles,
	}, db.PrepareRecordModel)
	if err = old.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	digest, err := old.Submit(ctx, old.Snapshot().Digest(), map[string]json.RawMessage{"Shipment": json.RawMessage(`{"fields":{"note":{"type":"short_text"}}}`)})
	if err != nil {
		t.Fatal(err)
	}
	name := filepath.Join(root, "definition", "objects", "Shipment.json")
	data, err := os.ReadFile(name)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(name, []byte("{broken"), 0600); err != nil {
		t.Fatal(err)
	}
	fresh := databaseCatalogService(root, state, db)
	if err = fresh.Publish(ctx); err == nil || !strings.Contains(err.Error(), "Shipment") {
		t.Fatal("expected source-specific error", err)
	}
	if b, err := os.ReadFile(name); err != nil || string(b) != "{broken" {
		t.Fatal("damaged input overwritten", err)
	}
	if err = os.WriteFile(name, data, 0600); err != nil {
		t.Fatal(err)
	}
	// A previous publisher exited before the database accepted a staged change.
	legacy := instance.NewFiles(root, state)
	if err := legacy.Stage(publication.Changes{Objects: map[string]json.RawMessage{"Shipment": json.RawMessage(`{"fields":{}}`)}}, digest, strings.Repeat("a", len(digest)), func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	// Force a failure midway through the catalog DDL.
	if _, err = pool.Exec(ctx, "CREATE TABLE mpcrm_metadata.index_members (reserved boolean)"); err != nil {
		t.Fatal(err)
	}
	if err = fresh.Publish(ctx); err == nil || !strings.Contains(err.Error(), "index_members") || fresh.Snapshot() != nil {
		t.Fatal("expected DDL failure after journal resolution", err)
	}
	prior, err := db.CatalogLayers(ctx)
	if err != nil || prior.Digest != digest || prior.Factory != nil || !bytes.Equal(prior.Custom["definition/objects/Shipment.json"], data) {
		t.Fatal("lost previous acceptance", err)
	}
	if _, err = pool.Exec(ctx, "DROP TABLE mpcrm_metadata.index_members"); err != nil {
		t.Fatal(err)
	}
	if err = fresh.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	restart := databaseCatalogService("", state, db)
	if err = restart.LoadAccepted(ctx); err != nil {
		t.Fatal(err)
	}
	before, was := old.Snapshot().ObjectACL("Shipment")
	after, is := restart.Snapshot().ObjectACL("Shipment")
	if !was || !is || !reflect.DeepEqual(before, after) || restart.Snapshot().Digest() != digest {
		t.Fatal("upgrade changed definitions or permissions")
	}
}
