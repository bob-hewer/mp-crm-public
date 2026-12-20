package instance_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"testing"
	"testing/fstest"

	"mpcrm/internal/config"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/instance"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/internal/postgres"
	testmetadata "mpcrm/internal/testutil/metadata"
	"mpcrm/resources"
)

// Build the files shipped by the next binary, including one previously unknown
// factory object. The installation cannot infer its role keys from embedded ACLs.
func releaseWithDelivery(t *testing.T, original fs.FS, recipe metadata.RoleTemplate) fs.FS {
	t.Helper()
	next := fstest.MapFS{}
	if err := fs.WalkDir(original, ".", func(name string, e fs.DirEntry, err error) error {
		if err != nil || e.IsDir() {
			return err
		}
		raw, err := fs.ReadFile(original, name)
		if err == nil {
			next[name] = &fstest.MapFile{Data: raw}
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
	put := func(path string, data map[string]any, format, revision int) {
		raw, err := json.Marshal(data)
		if err != nil {
			t.Fatal(err)
		}
		if len(data) > 0 {
			raw = append([]byte(","), raw[1:]...)
		} else {
			raw = []byte("}")
		}
		prefix := fmt.Sprintf(`{"FormatVersion":%d,"RevisionVersion":%d`, format, revision)
		next[path] = &fstest.MapFile{Data: append([]byte(prefix), raw...)}
	}
	put(metadata.GeneralRoleTemplatePath, map[string]any{"objects": recipe.Objects, "admin": recipe.Admin, "files": recipe.Files}, 1, 3)
	put("definition/objects/Delivery.json", map[string]any{}, 1, 1)
	put("protection/objects/Delivery.json", map[string]any{"visible": true, "objectUse": map[string]any{"visible": true, "relatable": true}, "fields": map[string]any{"createdBy": map[string]any{"visible": true}}}, 1, 1)
	put(metadata.ObjectACLPath("Delivery"), recipe.ObjectPolicy(metadata.GeneralRoleKey), 2, 1)
	return next
}

func TestFactoryRoleUpgradePreservesIndependentObjectPolicies(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	conn := pool.Config().ConnConfig
	db, err := postgres.Open(ctx, config.PostgresConfig{User: conn.User, Password: conn.Password, Host: conn.Host, Port: int(conn.Port), Database: conn.Database})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	root, state := t.TempDir(), filepath.Join(t.TempDir(), "state")
	original := resources.Factory()
	launch := func(factory fs.FS) *publication.Service {
		t.Helper()
		s := publication.New(factory, instance.NewFiles(root, state), publication.Acceptance{Apply: db.PublishCatalogExpected, RoleKeys: db.RoleKeys, PendingRoleKeys: db.PendingRoleKeys, Current: db.CatalogPublication, SourceFiles: db.CatalogSourceFiles, LegacyACL: db.LegacyRecordACL, PublishObjectACL: db.PublishObjectACL, PublishObjectDefinitions: db.PublishObjectDefinitions, PublishRoleDefinition: db.PublishRoleDefinition}, db.PrepareRecordModel)
		if err := s.Publish(ctx); err != nil {
			t.Fatal(err)
		}
		return s
	}
	// The previously accepted role and its factory baseline predate
	// protected fields, module access, split key operations, audit, automations and
	// the grant for scheduling one update.
	prior, err := metadata.ReadGeneralRoleTemplate(original)
	if err != nil {
		t.Fatal(err)
	}
	delete(prior.Objects.Actions, metadata.ProtectedFieldsAction)
	for _, name := range []string{"crm", "tasks", "actions", "audit", "automations", "triggers", "webhooks", "users", "roles", "sharedFilters"} {
		delete(prior.Admin, name)
	}
	delete(prior.Admin["jobs"], "create")
	prior.Admin["apiKeys"] = map[string]bool{"update": false}
	legacy, err := json.Marshal(map[string]any{
		"FormatVersion": 1, "RevisionVersion": 7,
		"objects": prior.Objects, "files": prior.Files, "admin": prior.Admin,
		metadata.RoleFactoryBaseKey: prior,
	})
	if err != nil {
		t.Fatal(err)
	}
	generalPath := filepath.Join(root, metadata.GeneralRoleTemplatePath)
	if err = os.MkdirAll(filepath.Dir(generalPath), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(generalPath, legacy, 0600); err != nil {
		t.Fatal(err)
	}
	// A site may grant key management directly on the resource, leaving the
	// defaults for users of future roles unchanged.
	const keyPolicy = "acl/admin/apiKeys.json"
	keys := []byte(`{"FormatVersion":1,"RevisionVersion":3,"general":{"update":{}}}`)
	if err = os.MkdirAll(filepath.Join(root, "acl/admin"), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(root, keyPolicy), keys, 0600); err != nil {
		t.Fatal(err)
	}
	accepted, err := metadata.Load(original, os.DirFS(root))
	if err != nil {
		t.Fatal(err)
	}
	if err = db.PublishCatalog(ctx, accepted.WithSourceFiles(map[string][]byte{metadata.GeneralRoleTemplatePath: legacy, keyPolicy: keys}), true); err != nil {
		t.Fatal(err)
	}
	s := launch(original)
	migrated, err := os.ReadFile(generalPath)
	if err != nil {
		t.Fatal(err)
	}
	var saved struct {
		RevisionVersion int
		Objects         struct{ Actions map[string]string }
		Baseline        metadata.RoleTemplate `json:"$factoryBase"`
	}
	if err = json.Unmarshal(migrated, &saved); err != nil {
		t.Fatal(err)
	}
	if saved.RevisionVersion != 8 || saved.Objects.Actions[metadata.ProtectedFieldsAction] != "none" ||
		saved.Baseline.Objects.Actions[metadata.ProtectedFieldsAction] != "none" {
		t.Fatalf("role and baseline were not upgraded safely: %s", migrated)
	}
	general := access.Membership{Roles: map[string]bool{metadata.GeneralRoleID: true}}
	if !s.Snapshot().AllowsResource("admin", "jobs", "create", general) ||
		s.Snapshot().AllowsResource("admin", "jobs", "read", general) ||
		s.Snapshot().AllowsResource("admin", "jobs", "update", general) {
		t.Fatal("only deferred update creation was available before the upgrade")
	}
	for _, op := range [][2]string{{"audit", "read"}, {"automations", "read"}, {"automations", "update"}, {"automations", "create"}, {"triggers", "update"}, {"webhooks", "update"}, {"users", "read"}, {"roles", "read"}, {"sharedFilters", "update"}} {
		if !s.Snapshot().ValidResourceAction("admin", op[0], op[1]) || s.Snapshot().AllowsResource("admin", op[0], op[1], general) {
			t.Fatal("missing or granted administrative operation after upgrade", op)
		}
	}
	for _, module := range []string{"crm", "tasks"} {
		if !s.Snapshot().AllowsResource("admin", module, "read", general) {
			t.Fatal("lost access to", module)
		}
	}
	for _, op := range []string{"read", "create", "update"} {
		if !s.Snapshot().AllowsResource("admin", "apiKeys", op, general) ||
			s.Snapshot().AllowsResource("admin", "actions", op, general) {
			t.Fatal("wrong delegated operations after upgrade", op)
		}
	}
	accounts := db.Accounts()
	if err := iam.NewRegistration(accounts).Register(ctx, "migrationadmin", "role migration test pass!", nil); err != nil {
		t.Fatal(err)
	}
	uid, _, err := accounts.Credential(ctx, "migrationadmin")
	if err != nil {
		t.Fatal(err)
	}
	actor := iam.Principal{SubjectID: uid}
	create := func(names ...string) {
		t.Helper()
		defs := map[string]json.RawMessage{}
		for _, name := range names {
			defs[name] = json.RawMessage(`{}`)
		}
		if _, err := s.SubmitAs(ctx, actor, s.Snapshot().Digest(), defs); err != nil {
			t.Fatal(err)
		}
	}
	create("Invoice", "Receipt")
	repo := db.Records(s.Snapshot).WithRolePublication(s.PublishPendingRoles)
	sales, err := repo.Create(ctx, actor, "Role", records.Change{Values: map[string]any{"name": "Sales", "key": "sales"}})
	if err != nil {
		t.Fatal(err)
	}
	salesMember := access.Membership{Roles: map[string]bool{sales.ID: true}}
	if s.Snapshot().AllowsResource("admin", "jobs", "read", salesMember) ||
		s.Snapshot().AllowsResource("admin", "jobs", "update", salesMember) ||
		s.Snapshot().AllowsResource("admin", "audit", "read", salesMember) {
		t.Fatal("new role gained audit or queue administration after migration")
	}
	if d, ok := s.Snapshot().RecordPermissions("ResourceSection", salesMember); !ok || !d.AllowsObject("ResourceSection", "read") {
		t.Fatal("missing planning folder grant after migration")
	}
	for _, op := range []string{"read", "create", "update"} {
		if s.Snapshot().AllowsResource("admin", "apiKeys", op, salesMember) {
			t.Fatal("copied the independent override to the new role", op)
		}
	}
	policy, err := s.ObjectACL(ctx, "Invoice")
	if err != nil {
		t.Fatal(err)
	}
	for i, g := range policy.Grants {
		if g.RoleID == metadata.GeneralRoleID && g.Action == "read" {
			policy.Grants[i].Fields = []string{"name"}
		}
	}
	policy.Grants = append(policy.Grants, metadata.RoleGrant{RoleID: sales.ID, Action: metadata.ProtectedFieldsAction, Scope: "all"})
	// Simulate legacy local edits through the operator's files. The current
	// browser publisher rejects changes to General, even for administrators.
	raw, err := s.Snapshot().ACLOverride("Invoice", policy.ObjectACL)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, metadata.ObjectACLPath("Invoice")), raw, 0600); err != nil {
		t.Fatal(err)
	}
	legacyRole := saved.Baseline
	legacyRole.Objects.Actions["attach"] = "none"
	legacyRole.Admin["jobs"]["create"] = false
	edited, err := json.Marshal(legacyRole)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(generalPath, edited, 0600); err != nil {
		t.Fatal(err)
	}
	if err = s.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	recipe, err := metadata.ReadGeneralRoleTemplate(original)
	if err != nil {
		t.Fatal(err)
	}
	if recipe.Objects.Actions["attach"] != "all" {
		t.Fatal("local role edit changed factory")
	}
	recipe.Objects.Actions["read"] = "own"
	recipe.Objects.Actions["delete"] = "all"
	next := releaseWithDelivery(t, original, recipe)
	s = launch(next)
	if s.Snapshot().AllowsResource("admin", "jobs", "create", general) {
		t.Fatal("upgrade restored an explicitly revoked scheduling grant")
	}
	check := func(object string, restricted, fresh bool) {
		t.Helper()
		active, ok := s.Snapshot().ObjectACL(object)
		if !ok {
			t.Fatal(object)
		}
		action := func(id, name string) (string, []string) {
			t.Helper()
			var scope string
			var fields []string
			for _, g := range active.Grants {
				if g.RoleID == id && g.Action == name {
					if scope != "" {
						t.Fatalf("duplicate %s %s %s", object, id, name)
					}
					scope, fields = g.Scope, g.Fields
				}
			}
			return scope, fields
		}
		read, fields := action(metadata.GeneralRoleID, "read")
		if restricted {
			if read != "all" || len(fields) != 1 || fields[0] != "name" {
				t.Fatalf("lost local read rule: %s %v", read, fields)
			}
		} else if read != "own" || fields != nil {
			t.Fatalf("expected updated read on %s: %s %v", object, read, fields)
		}
		if got, _ := action(metadata.GeneralRoleID, "delete"); got != "all" {
			t.Fatalf("factory deletion missing on %s", object)
		}
		attach, _ := action(metadata.GeneralRoleID, "attach")
		if fresh && attach != "all" || !fresh && attach != "" {
			t.Fatalf("wrong General attach on %s: %s", object, attach)
		}
		if got, _ := action(metadata.GeneralRoleID, metadata.ProtectedFieldsAction); got != "" {
			t.Fatalf("General gained protected access on %s", object)
		}
		protected, _ := action(sales.ID, metadata.ProtectedFieldsAction)
		if object == "Invoice" && protected != "all" || object != "Invoice" && protected != "" {
			t.Fatalf("wrong protected access on %s: %q", object, protected)
		}
		if got, _ := action(sales.ID, "read"); got != "all" {
			t.Fatalf("sales read changed to %s on %s", got, object)
		}
		if got, _ := action(sales.ID, "delete"); got != "own" {
			t.Fatalf("sales deletion scope changed on %s", object)
		}
		if got, _ := action(sales.ID, "attach"); got != "all" {
			t.Fatalf("sales lost attach on %s", object)
		}
		file := metadata.ObjectACLPath(object)
		raw, err := os.ReadFile(filepath.Join(root, file))
		if err != nil {
			t.Fatal(err)
		}
		var d map[string]json.RawMessage
		if err = json.Unmarshal(raw, &d); err != nil || d["general"] == nil || d["sales"] == nil {
			t.Fatalf("missing explicit role in %s: %s (%v)", file, raw, err)
		}
		digest, accepted, err := db.CatalogSourceFiles(ctx)
		if err != nil || digest != s.Snapshot().Digest() || !bytes.Equal(accepted[file], raw) {
			t.Fatalf("source not committed with publication for %s: %v", object, err)
		}
	}
	check("Invoice", true, false)
	check("Receipt", false, false)
	check("Delivery", false, true)
	revised, err := s.RoleDefinition(ctx, metadata.GeneralRoleKey)
	if err != nil || revised.Definition.Objects.Actions["attach"] != "none" || revised.Definition.Objects.Actions["read"] != "own" {
		t.Fatal("role migration", revised, err)
	}
	create("Shipment")
	check("Shipment", false, true)
	digest, files, err := db.CatalogSourceFiles(ctx)
	if err != nil {
		t.Fatal(err)
	}
	s = launch(next)
	current, unchanged, err := db.CatalogSourceFiles(ctx)
	if err != nil || current != digest || !maps.EqualFunc(unchanged, files, bytes.Equal) {
		t.Fatalf("reapplying factory release changed source bytes or revision: %v", err)
	}
}
