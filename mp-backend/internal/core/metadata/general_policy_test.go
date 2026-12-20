package metadata

import (
	"encoding/json"
	"maps"
	"reflect"
	"slices"
	"testing"
	"testing/fstest"

	"mpcrm/resources"
)

// P0: normalizing legacy files must grant exactly the current General actions,
// even when the previous complete policy intentionally denied every action.
func TestNormalizeGeneralObjectPoliciesFromFactory(t *testing.T) {
	factory := resources.Factory()
	for _, tc := range []struct {
		name, policy string
	}{
		{"missing", ""},
		{"complete deny", `{"FormatVersion":2,"RevisionVersion":1,"general":{}}`},
		{"complete read only", `{"FormatVersion":2,"RevisionVersion":1,"general":{"read":{"all":{"fields":["name"]}}}}`},
		{"legacy sparse deny", `{"FormatVersion":1,"RevisionVersion":1,"general":{"create":{"all":null}}}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			files := sourceFiles(map[string]string{"definition/objects/Proposal.json": `{}`})
			path := ObjectACLPath("Proposal")
			if tc.policy != "" {
				files[path] = &fstest.MapFile{Data: []byte(tc.policy)}
			}
			_, changes, err := NormalizeOverrides(factory, files)
			if err != nil {
				t.Fatal(err)
			}
			raw := changes["Proposal"]
			if raw == nil {
				t.Fatal("missing materialized policy")
			}
			files[path] = &fstest.MapFile{Data: raw}
			c, err := Load(factory, files)
			if err != nil {
				t.Fatal(err)
			}
			got, _ := c.ObjectACL("Proposal")
			want, _ := c.ObjectACL("User")
			if !reflect.DeepEqual(got.Grants, want.Grants) {
				t.Fatalf("General did not receive the factory grants: %+v", got.Grants)
			}
			if _, changes, err := NormalizeOverrides(factory, files); err != nil || len(changes) != 0 {
				t.Fatalf("repeated upgrade: %v %v", changes, err)
			}
		})
	}
}

// Compare the full roles and object headers apart from General. Every v2 policy must also carry its
// independently tested, complete General role, even when it has zero actions.
func policyMembers(t *testing.T, raw []byte) string {
	t.Helper()
	if raw == nil {
		return ""
	}
	var d map[string]json.RawMessage
	if err := json.Unmarshal(raw, &d); err != nil || string(d["FormatVersion"]) != "2" || len(d["general"]) < 2 || d["general"][0] != '{' {
		t.Fatalf("missing explicit General or object ACL format: %s (%v)", raw, err)
	}
	delete(d, "FormatVersion")
	delete(d, "general")
	stripped, err := json.Marshal(d)
	if err != nil {
		t.Fatal(err)
	}
	return string(stripped)
}

func TestNewRoleSeedIsIndependentAndCannotRegrantRevokedAccess(t *testing.T) {
	factory := resources.Factory()
	const id = "7143f43a-dad3-402e-aad6-0e5009b982f8"
	const path = "acl/objects/Proposal.json"
	roles := RoleKeys{"sales": id}
	files := sourceFiles(map[string]string{"definition/objects/Proposal.json": `{}`, path: `{"FormatVersion":2,"general":{}}`})
	load := func() *Catalog {
		c, err := LoadWithRoleKeys(factory, files, roles)
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	seed, err := load().ObjectPolicyWithNewRoles("Proposal", maps.Keys(roles))
	if err != nil {
		t.Fatal(err)
	}
	files[path].Data = seed
	active := load()
	p, _ := active.RecordACL("Proposal", map[string]bool{GeneralRoleID: true})
	sales, _ := active.RecordACL("Proposal", map[string]bool{id: true})
	if len(p.Grants) != 9 || len(sales.Grants) != 0 || policyMembers(t, seed) != `{"sales":{}}` {
		t.Fatalf("expected General and a blank custom role, got %s", seed)
	}
	granted, _ := active.ObjectACL("Proposal")
	granted.Grants = append(granted.Grants, RoleGrant{RoleID: id, Action: "read", Scope: "own"})
	files[path].Data, err = active.ACLOverride("Proposal", granted)
	if err != nil {
		t.Fatal(err)
	}
	active = load()
	deny, err := active.ACLOverride("Proposal", p)
	if err != nil {
		t.Fatal(err)
	}
	if policyMembers(t, deny) != `{"sales":{}}` {
		t.Fatalf("empty role removed: %s", deny)
	}
	files[path].Data = deny
	replay, err := load().ObjectPolicyWithNewRoles("Proposal", maps.Keys(roles))
	if err != nil || string(replay) != string(deny) {
		t.Fatalf("retry changed explicit deny: %s %v", replay, err)
	}
}

func TestNewObjectDeniesCustomRoleWithLegacyDefaults(t *testing.T) {
	f := resources.Factory()
	roles := RoleKeys{"sales": "7143f43a-dad3-402e-aad6-0e5009b982f8"}
	recipe, err := ReadGeneralRoleTemplate(f)
	if err != nil {
		t.Fatal(err)
	}
	sales := recipe
	sales.Objects.Actions = map[string]string{"read": "all"}
	general := recipe
	general.Objects.Actions = map[string]string{"update": "own"}
	defs := map[string]RoleTemplate{"sales": sales, "general": general}
	load := func(files map[string]string) *Catalog {
		t.Helper()
		c, err := LoadWithRoleKeys(f, sourceFiles(files), roles)
		if err != nil {
			t.Fatal(err)
		}
		return c.WithRoleDefinitions(defs)
	}
	prior := load(nil)
	files := map[string]string{"definition/objects/Proposal.json": `{}`}
	c := load(files)
	seed, err := c.NewObjectPolicy("Proposal", defs)
	if err != nil {
		t.Fatal(err)
	}
	files[ObjectACLPath("Proposal")] = string(seed)
	if policyMembers(t, seed) != `{"$ownerField":"createdBy","sales":{}}` {
		t.Fatalf("legacy role defaults opened a new object: %s", seed)
	}
	if !load(files).HasSameACLOverrides(prior) {
		t.Fatal("definition save rejected a new object with only General grants")
	}
	var doc map[string]any
	if err = json.Unmarshal(seed, &doc); err != nil {
		t.Fatal(err)
	}
	doc["sales"].(map[string]any)["archive"] = map[string]any{"all": map[string]any{}}
	changed, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	files[ObjectACLPath("Proposal")] = string(changed)
	if load(files).HasSameACLOverrides(prior) {
		t.Fatal("definition save could grant archive beyond the template")
	}
}

func TestRoleMigrationPreservesCustomizedOperationsAndOtherRoles(t *testing.T) {
	f := resources.Factory()
	const id = "7143f43a-dad3-402e-aad6-0e5009b982f8"
	old, err := ReadGeneralRoleTemplate(f)
	if err != nil {
		t.Fatal(err)
	}
	next := old
	next.Objects.Actions = map[string]string{"create": "own", "update": "none", ProtectedFieldsAction: "all", "read": "own"}
	initial := `{"FormatVersion":2,"$ownerField":"createdBy","general":{"read":{"own":{}}},"sales":{"create":{"all":{}},"update":{"all":{}},"read":{"all":{"fields":["name"]}}}}`
	files := map[string]string{"definition/objects/Proposal.json": `{}`, ObjectACLPath("Proposal"): initial}
	load := func() *Catalog {
		t.Helper()
		c, err := LoadWithRoleKeys(f, sourceFiles(files), RoleKeys{"sales": id})
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	raw, err := load().MigrateObjectRole("Proposal", "sales", old, next)
	if err != nil {
		t.Fatal(err)
	}
	files[ObjectACLPath("Proposal")] = string(raw)
	active, _ := load().ObjectACL("Proposal")
	if active.OwnerField != "createdBy" || len(active.Grants) != 4 {
		t.Fatalf("incorrect migration: %s", raw)
	}
	for _, g := range active.Grants {
		switch {
		case g.RoleID == GeneralRoleID && g.Action == "read" && g.Scope == "own":
		case g.RoleID == id && g.Action == "create" && g.Scope == "own":
		case g.RoleID == id && g.Action == ProtectedFieldsAction && g.Scope == "all":
		case g.RoleID == id && g.Action == "read" && g.Scope == "all" && slices.Equal(g.Fields, []string{"name"}):
		default:
			t.Fatalf("unexpected migrated grant: %+v", g)
		}
	}
}
