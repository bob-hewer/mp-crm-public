package metadata

import (
	"encoding/json"
	"testing"

	"mpcrm/internal/core/access"
	"mpcrm/resources"
)

// Each new role copies the immutable factory template even if the installation
// previously removed the live General grants, including tombstones in v1 files.
func TestRoleCreationCopiesFactoryResourceGrantsToEveryResource(t *testing.T) {
	const sales = "f192d312-6cd1-4aba-be2a-0b797579ea8e"
	const audit = "35869740-b283-4030-8504-632374d7ad71"
	roles := RoleKeys{"sales": sales, "auditor": audit}
	old := map[string]string{
		"acl/files/files.json":    `{"grants":{"` + GeneralRoleID + `/create":null,"` + GeneralRoleID + `/read":null,"` + audit + `/delete":{}}}`,
		"acl/admin/metadata.json": `{"auditor":{}}`,
	}
	source := map[string][]byte{}
	for k, v := range old {
		source[k] = []byte(v)
	}
	c, err := LoadWithRoleKeys(resources.Factory(), sourceFiles(old), roles)
	if err != nil {
		t.Fatal(err)
	}
	template, err := ReadGeneralRoleTemplate(resources.Factory())
	if err != nil {
		t.Fatal(err)
	}
	admin, files, err := c.SeedRoleResources(roles, []string{"sales"}, template, source)
	if err != nil {
		t.Fatal(err)
	}
	for space, group := range map[string]map[string]json.RawMessage{"files": files, "admin": admin} {
		if len(group) != len(c.resourcePolicies[space]) {
			t.Fatalf("missing %s policies: %v", space, group)
		}
		for resource, raw := range group {
			var d map[string]map[string]any
			if err := json.Unmarshal(raw, &d); err != nil || d["sales"] == nil {
				t.Fatalf("missing sales: %s (%v)", raw, err)
			}
			key := "acl/" + space + "/" + resource + ".json"
			source[key] = raw
			old[key] = string(raw)
		}
	}
	next, err := LoadWithRoleKeys(resources.Factory(), sourceFiles(old), roles)
	if err != nil {
		t.Fatal(err)
	}
	has := func(role, space, res, op string) bool {
		return next.AllowsResource(space, res, op, access.Membership{Roles: map[string]bool{role: true}})
	}
	for _, a := range []string{"read", "create"} {
		if !has(sales, "files", "files", a) || has(GeneralRoleID, "files", "files", a) {
			t.Fatalf("wrong %s grants", a)
		}
	}
	if !has(audit, "files", "files", "delete") || has(sales, "files", "files", "delete") || has(sales, "files", "logs", "read") {
		t.Fatal("unexpected grants")
	}
	var retained map[string]any
	if err := json.Unmarshal(source["acl/admin/metadata.json"], &retained); err != nil || retained["auditor"] == nil {
		t.Fatal("prior empty role was lost")
	}
	// An explicit empty group must survive a retry.
	source["acl/files/files.json"] = []byte(`{"sales":{}}`)
	a2, f2, err := next.SeedRoleResources(roles, []string{"sales"}, template, source)
	if err != nil || len(a2)+len(f2) != 0 {
		t.Fatal("retry reapplied seed:", a2, f2, err)
	}
}

func TestRoleResourceMigrationKeepsIndependentEditsAndPinsDeniedOperations(t *testing.T) {
	f := resources.Factory()
	const audit = "35869740-b283-4030-8504-632374d7ad71"
	roles := RoleKeys{"auditor": audit}
	disk := map[string]string{"acl/files/files.json": `{"general":{"create":null,"delete":{}},"auditor":{"read":{}}}`}
	source := map[string][]byte{}
	for k, s := range disk {
		source[k] = []byte(s)
	}
	c, err := LoadWithRoleKeys(f, sourceFiles(disk), roles)
	if err != nil {
		t.Fatal(err)
	}
	old, err := ReadGeneralRoleTemplate(f)
	if err != nil {
		t.Fatal(err)
	}
	updated, err := ReadGeneralRoleTemplate(f)
	if err != nil {
		t.Fatal(err)
	}
	updated.Files["files"]["read"] = false
	updated.Admin["metadata"]["read"] = true
	admin, files, err := c.MigrateRoleResources(roles, "general", old, updated, source, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != len(c.resourcePolicies["files"]) || len(admin) != len(c.resourcePolicies["admin"]) {
		t.Fatal("missing explicit policies")
	}
	for cat, changes := range map[string]map[string]json.RawMessage{"files": files, "admin": admin} {
		for res, raw := range changes {
			disk["acl/"+cat+"/"+res+".json"] = string(raw)
		}
	}
	after, err := LoadWithRoleKeys(f, sourceFiles(disk), roles)
	if err != nil {
		t.Fatal(err)
	}
	general := access.Membership{Roles: map[string]bool{GeneralRoleID: true}}
	if !after.AllowsResource("files", "files", "delete", general) || after.AllowsResource("files", "files", "read", general) || after.AllowsResource("files", "files", "create", general) || !after.AllowsResource("admin", "metadata", "read", general) || !after.AllowsResource("files", "files", "read", access.Membership{Roles: map[string]bool{audit: true}}) {
		t.Fatal("migrated resource permissions differ")
	}
	var pinned map[string]map[string]any
	if err := json.Unmarshal(files["logs"], &pinned); err != nil {
		t.Fatal(err)
	}
	for _, a := range []string{"create", "read", "delete"} {
		v, ok := pinned["general"][a]
		if !ok || v != nil {
			t.Fatal("deny was not explicit", files["logs"])
		}
	}
	a2, f2, err := after.MigrateRoleResources(roles, "general", updated, updated, source, false)
	if err != nil || len(a2)+len(f2) != 0 {
		t.Fatal("no-op rewrote policies", a2, f2, err)
	}
}

func TestRoleResourceSettingsMatchThePublishedSections(t *testing.T) {
	f := resources.Factory()
	c, err := Load(f, nil)
	if err != nil {
		t.Fatal(err)
	}
	rules, err := ReadGeneralRoleTemplate(f)
	if err != nil {
		t.Fatal(err)
	}
	if err = c.ValidateRoleResources(rules); err != nil {
		t.Fatal(err)
	}
	rules.Admin["invented"] = map[string]bool{"update": true}
	if err = c.ValidateRoleResources(rules); err == nil {
		t.Fatal("unrecognized admin section accepted")
	}
	delete(rules.Admin, "invented")
	delete(rules.Files["logs"], "read")
	if err = c.ValidateRoleResources(rules); err == nil {
		t.Fatal("incomplete resource actions accepted")
	}
}

func TestFreshInstallRoleUsesCurrentFactoryRecipeAndPreservesAuthoredDecisions(t *testing.T) {
	f := resources.Factory()
	disk := map[string]string{"acl/files/files.json": `{"grants":{"` + GeneralRoleID + `/create":null,"` + GeneralRoleID + `/delete":{}}}`}
	source := map[string][]byte{}
	for k, s := range disk {
		source[k] = []byte(s)
	}
	c, err := Load(f, sourceFiles(disk))
	if err != nil {
		t.Fatal(err)
	}
	recipe, err := ReadGeneralRoleTemplate(f)
	if err != nil {
		t.Fatal(err)
	}
	recipe.Files["files"]["read"] = false
	recipe.Admin["metadata"]["read"] = true
	admin, files, err := c.MaterializeRoleResources(nil, GeneralRoleKey, recipe, source)
	if err != nil {
		t.Fatal(err)
	}
	for cat, changes := range map[string]map[string]json.RawMessage{"files": files, "admin": admin} {
		for res, raw := range changes {
			disk["acl/"+cat+"/"+res+".json"] = string(raw)
		}
	}
	after, err := Load(f, sourceFiles(disk))
	if err != nil {
		t.Fatal(err)
	}
	m := access.Membership{Roles: map[string]bool{GeneralRoleID: true}}
	if !after.AllowsResource("admin", "metadata", "read", m) || after.AllowsResource("files", "files", "read", m) {
		t.Fatal("unconfigured actions did not follow current recipe")
	}
	if !after.AllowsResource("files", "files", "delete", m) || after.AllowsResource("files", "files", "create", m) {
		t.Fatal("explicit operator settings were replaced")
	}
}
