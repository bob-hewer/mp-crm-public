package instance_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"testing/fstest"
	"time"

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

// P0: compare the published object and role views, persisted rows and runtime
// permissions to the shipped template, including CRM and task objects.
func checkGeneralPolicies(t *testing.T, c *metadata.Catalog, template metadata.RoleTemplate) {
	t.Helper()
	view, ok := c.InspectRole(metadata.GeneralRoleKey)
	if !ok || !reflect.DeepEqual(view.Definition.Objects, template.Objects) {
		t.Fatal("materialized General settings differ from the factory template", view.Definition.Objects)
	}
	want := metadata.ObjectACL{}
	for action, scope := range template.Objects.Actions {
		if scope != "none" {
			want.Grants = append(want.Grants, metadata.RoleGrant{RoleID: metadata.GeneralRoleID, Action: action, Scope: scope})
		}
	}
	want = metadata.CanonicalACL(want)
	member := access.Membership{Roles: map[string]bool{metadata.GeneralRoleID: true}}
	files := c.SourceFiles()
	for object := range c.Definitions().Objects {
		policy, ok := c.ObjectACL(object)
		if !ok || object == "Task" && policy.OwnerField != "assignee" {
			t.Fatal("missing object or changed task assignee", object, policy.OwnerField)
		}
		selected, ok := c.RecordACL(object, member.Roles)
		if !ok || !reflect.DeepEqual(selected.Grants, want.Grants) {
			t.Fatalf("unexpected General grants on %s: %+v", object, selected.Grants)
		}
		if c.ObjectUse(object).Visible && !reflect.DeepEqual(view.Policies[object].Grants, want.Grants) {
			t.Fatalf("role matrix disagrees with object policy on %s", object)
		}
		var raw map[string]any
		if err := json.Unmarshal(files[metadata.ObjectACLPath(object)], &raw); err != nil ||
			!reflect.DeepEqual(raw[metadata.GeneralRoleKey], template.ObjectPolicy(metadata.GeneralRoleKey)[metadata.GeneralRoleKey]) {
			t.Fatalf("wrong General source for %s: %v %v", object, raw, err)
		}
		effective, ok := c.RecordPermissions(object, member)
		if !ok || !effective.AllowsObject(object, "read") ||
			effective.Permits("read", metadata.ScopeAll, "") != (template.Objects.Actions["read"] == "all") ||
			!effective.Permits("read", metadata.ScopeAll|metadata.ScopeOwn, "") {
			t.Fatalf("wrong employee read scope for %s: %+v", object, effective)
		}
	}
}

func TestFactoryGeneralOnInstallationAndObjectRestore(t *testing.T) {
	ctx := t.Context()
	files := instance.NewFiles(t.TempDir(), filepath.Join(t.TempDir(), "state"))
	var accepted *metadata.Catalog
	db := publication.Acceptance{
		Current: func(context.Context) (string, error) {
			if accepted == nil {
				return "", nil
			}
			return accepted.Digest(), nil
		},
		Apply: func(_ context.Context, c *metadata.Catalog, _ bool, _ string) error {
			accepted = c
			return nil
		},
	}
	factory := resources.Factory()
	template, err := metadata.ReadGeneralRoleTemplate(factory)
	if err != nil {
		t.Fatal(err)
	}
	service := publication.New(factory, files, db, nil)
	if err := service.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	checkGeneralPolicies(t, service.Snapshot(), template)
	save := func(body string) {
		t.Helper()
		if _, err := service.Submit(ctx, accepted.Digest(), map[string]json.RawMessage{"Invoice": json.RawMessage(body)}); err != nil {
			t.Fatal(err)
		}
	}
	save(`{}`)
	save(`{"settings":{"archived":true}}`)
	// During the upgrade the object is absent from the record workspace.
	db.SourceFiles = func(context.Context) (string, map[string][]byte, error) {
		return accepted.Digest(), accepted.SourceFiles(), nil
	}
	template.Objects.Actions["attach"] = "none"
	service = publication.New(releaseWithDelivery(t, factory, template), files, db, nil)
	if err := service.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	if service.Snapshot().HasRecordObject("Invoice") {
		t.Fatal("upgrade made an archived object available")
	}
	save(`{}`)
	checkGeneralPolicies(t, service.Snapshot(), template)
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
	if s.Snapshot().AllowsResource("admin", "jobs", "create", general) ||
		s.Snapshot().AllowsResource("admin", "jobs", "read", general) ||
		s.Snapshot().AllowsResource("admin", "jobs", "update", general) {
		t.Fatal("a missing historical scheduling grant must not grant queue administration")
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
	// Model an existing role that predates empty defaults. Keep its active
	// grants on these objects even when the factory changes and adds others.
	view, err := s.RoleDefinition(ctx, "sales")
	if err != nil {
		t.Fatal(err)
	}
	view.Definition.Admin["tasks"]["read"] = true
	definition, err := json.Marshal(view.Definition)
	if err != nil {
		t.Fatal(err)
	}
	grants := []metadata.RoleGrant{
		{RoleID: sales.ID, Action: "read", Scope: "all"},
		{RoleID: sales.ID, Action: "delete", Scope: "own"},
		{RoleID: sales.ID, Action: "attach", Scope: "all"},
	}
	if err := s.SubmitRoleDefinition(ctx, actor, "sales", view.Revision, definition, map[string][]metadata.RoleGrant{
		"Invoice": grants, "Receipt": grants, "ResourceSection": grants,
	}); err != nil {
		t.Fatal(err)
	}
	// The employee has only General via a group. Keep a separate direct
	// assignment to Sales so a migration cannot silently replace either link.
	invite, err := accounts.IssueInvitation(ctx, actor, "migrationmember", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if err = iam.NewRegistration(accounts).Register(ctx, "migrationmember", "employee test pass!", &invite); err != nil {
		t.Fatal(err)
	}
	memberID, _, err := accounts.Credential(ctx, "migrationmember")
	if err != nil {
		t.Fatal(err)
	}
	member := iam.Principal{SubjectID: memberID}
	link := func(id string) []any { return []any{map[string]any{"id": id}} }
	group, err := repo.Create(ctx, actor, "Group", records.Change{Values: map[string]any{
		"name": "Staff", "users": link(memberID), "roles": link(metadata.GeneralRoleID),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repo.ChangeLink(ctx, actor, "Role", sales.ID, "users", records.Ref{Object: "User", ID: uid}, true, sales.Version); err != nil {
		t.Fatal(err)
	}
	memberships := func() []any {
		t.Helper()
		current := db.Records(s.Snapshot)
		user, err := current.Get(ctx, actor, "User", memberID)
		if err != nil {
			t.Fatal(err)
		}
		staff, err := current.Get(ctx, actor, "Group", group.ID)
		if err != nil {
			t.Fatal(err)
		}
		direct, err := current.Get(ctx, actor, "Role", sales.ID)
		if err != nil {
			t.Fatal(err)
		}
		return []any{user.Values["roles"], user.Values["groups"], staff.Values["users"], staff.Values["roles"], direct.Values["users"]}
	}
	before := memberships()
	foreign, err := repo.Create(ctx, actor, "Receipt", records.Change{Values: map[string]any{"name": "Foreign"}})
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
	empty := []byte(`{"FormatVersion":2,"general":{},"sales":{"read":{"all":{}},"delete":{"own":{}},"attach":{"all":{}}}}`)
	if err = os.WriteFile(filepath.Join(root, metadata.ObjectACLPath("Receipt")), empty, 0600); err != nil {
		t.Fatal(err)
	}
	legacySales := view.Definition
	legacySales.Objects = saved.Baseline.Objects
	salesDoc, err := json.Marshal(legacySales)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(root, metadata.RoleDefinitionPath("sales")), salesDoc, 0600); err != nil {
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
	checkGeneralPolicies(t, s.Snapshot(), recipe)
	if _, err := repo.Get(ctx, member, "Receipt", foreign.ID); err != nil {
		t.Fatal("General member cannot read all receipts after repair", err)
	}
	own, err := repo.Create(ctx, member, "Receipt", records.Change{Values: map[string]any{"name": "Own"}})
	if err != nil {
		t.Fatal("General member cannot create a receipt after repair", err)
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
	checkGeneralPolicies(t, s.Snapshot(), recipe)
	check := func(object string) {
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
		protected, _ := action(sales.ID, metadata.ProtectedFieldsAction)
		if object == "Invoice" && protected != "all" || object != "Invoice" && protected != "" {
			t.Fatalf("wrong protected access on %s: %q", object, protected)
		}
		if object == "Delivery" || object == "Shipment" {
			if p, ok := s.Snapshot().RecordACL(object, salesMember.Roles); !ok || len(p.Grants) != 0 {
				t.Fatalf("legacy defaults granted access to %s: %+v", object, p.Grants)
			}
		} else {
			if got, _ := action(sales.ID, "read"); got != "all" {
				t.Fatalf("sales read changed to %s on %s", got, object)
			}
			if got, _ := action(sales.ID, "delete"); got != "own" {
				t.Fatalf("sales deletion scope changed on %s", object)
			}
			if got, _ := action(sales.ID, "attach"); got != "all" {
				t.Fatalf("sales lost attach on %s", object)
			}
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
	check("Invoice")
	check("Receipt")
	check("Delivery")
	create("Shipment")
	check("Shipment")
	checkGeneralPolicies(t, s.Snapshot(), recipe)
	digest, files, err := db.CatalogSourceFiles(ctx)
	if err != nil {
		t.Fatal(err)
	}
	s = launch(next)
	checkGeneralPolicies(t, s.Snapshot(), recipe)
	if !reflect.DeepEqual(before, memberships()) {
		t.Fatal("General update changed memberships")
	}
	repo = db.Records(s.Snapshot)
	if _, err := repo.Get(ctx, member, "Receipt", foreign.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("updated General must restrict reading to own receipts", err)
	}
	if _, err := repo.Get(ctx, member, "Receipt", own.ID); err != nil {
		t.Fatal("updated General hid the employee's own receipt", err)
	}
	current, unchanged, err := db.CatalogSourceFiles(ctx)
	if err != nil || current != digest || !maps.EqualFunc(unchanged, files, bytes.Equal) {
		t.Fatalf("reapplying factory release changed source bytes or revision: %v", err)
	}
}

// P0. Independent resource files can disagree with a stored role template.
// Upgrade from what the user could actually do before the publication.
func TestSettingsRoleUpgrade(t *testing.T) {
	ctx := t.Context()
	root := t.TempDir()
	files := instance.NewFiles(root, filepath.Join(t.TempDir(), "state"))
	roles := metadata.RoleKeys{"issuer": records.NewID(), "reader": records.NewID(), "manager": records.NewID()}
	var accepted *metadata.Catalog
	service := publication.New(resources.Factory(), files, publication.Acceptance{
		RoleKeys: func(context.Context) (map[string]string, error) { return roles, nil },
		Current: func(context.Context) (string, error) {
			if accepted != nil {
				return accepted.Digest(), nil
			}
			return "", nil
		},
		Apply: func(_ context.Context, c *metadata.Catalog, _ bool, _ string) error { accepted = c; return nil },
	}, nil)
	if err := os.MkdirAll(filepath.Join(root, "acl/admin"), 0700); err != nil {
		t.Fatal(err)
	}
	for resource, body := range map[string]string{
		"apiKeys":  `{"issuer":{"create":{}},"reader":{"read":{}},"manager":{"update":{}}}`,
		"storage":  `{"reader":{"update":{}}}`,
		"roles":    `{"issuer":{"read":{}}}`,
		"jobs":     `{"manager":{"create":{}}}`,
		"triggers": `{"reader":{"update":{}}}`,
	} {
		if err := os.WriteFile(filepath.Join(root, "acl/admin", resource+".json"), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := service.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	for key, id := range roles {
		member := access.Membership{Roles: map[string]bool{id: true}}
		allows := func(resource, action string) bool { return accepted.AllowsResource("admin", resource, action, member) }
		if !allows("apiKeys", "read") || allows("apiKeys", "update") != (key != "reader") ||
			allows("apiKeys", "create") != (key != "reader") || allows("outgoing", "read") != (key == "manager") ||
			allows("outgoing", "update") != (key == "manager") {
			t.Fatalf("incorrect integration rights for %s", key)
		}
		for _, op := range []string{"read", "create", "update"} {
			if allows("jobs", op) != (key == "manager") || allows("automations", op) != (key == "reader") || allows("actions", op) {
				t.Fatalf("misapplied settings upgrade on %s for %s", op, key)
			}
		}
		if allows("audit", "read") || allows("users", "read") ||
			allows("groups", "read") != (key == "issuer") || allows("storage", "read") != (key == "reader") {
			t.Fatalf("a sibling setting changed for %s", key)
		}
	}
	prior := accepted.SourceFiles()
	if err := service.Publish(ctx); err != nil || !maps.EqualFunc(prior, accepted.SourceFiles(), bytes.Equal) {
		t.Fatal("second upgrade changed the published settings", err)
	}
}
