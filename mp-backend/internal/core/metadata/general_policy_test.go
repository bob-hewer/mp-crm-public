package metadata

import (
	"encoding/json"
	"slices"
	"testing"

	"mpcrm/resources"
)

func TestExplicitGeneralObjectDocumentDoesNotInheritSeedGrants(t *testing.T) {
	for _, tc := range []struct {
		name, policy string
		read, create bool
	}{
		{"missing", "", true, true},
		{"complete deny", `{"FormatVersion":2,"RevisionVersion":1,"general":{}}`, false, false},
		{"complete read only", `{"FormatVersion":2,"RevisionVersion":1,"general":{"read":{"all":{}}}}`, true, false},
		{"legacy sparse deny", `{"FormatVersion":1,"RevisionVersion":1,"general":{"create":{"all":null}}}`, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			files := sourceFiles(map[string]string{"definition/objects/Proposal.json": `{}`})
			if tc.policy != "" {
				files[ObjectACLPath("Proposal")] = sourceFiles(map[string]string{"acl": tc.policy})["acl"]
			}
			c, err := Load(resources.Factory(), files)
			if err != nil {
				t.Fatal(err)
			}
			p, _ := c.ObjectACL("Proposal")
			has := func(action string) bool {
				return slices.ContainsFunc(p.Grants, func(g RoleGrant) bool { return g.RoleID == GeneralRoleID && g.Action == action })
			}
			if has("read") != tc.read || has("create") != tc.create {
				t.Fatal(p.Grants)
			}
			_, changes, err := NormalizeOverrides(resources.Factory(), files)
			if err != nil {
				t.Fatal(err)
			}
			pending, ok := changes["Proposal"]
			if tc.name == "missing" || tc.name == "legacy sparse deny" {
				if !ok {
					t.Fatal("missing materialized policy")
				}
			} else if ok {
				t.Fatal("rewrote already complete policy", string(pending))
			}
			if ok {
				var d map[string]json.RawMessage
				if err = json.Unmarshal(pending, &d); err != nil || d["general"] == nil || string(d["FormatVersion"]) != "2" {
					t.Fatalf("invalid policy %s: %v", pending, err)
				}
				fresh, err := LoadChanges(resources.Factory(), files, nil, changes)
				if err != nil || fresh.Digest() != c.Digest() {
					t.Fatal("materialization changed effective grants", err)
				}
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
	recipe, err := ReadGeneralRoleTemplate(factory)
	if err != nil {
		t.Fatal(err)
	}
	defs := map[string]RoleTemplate{"sales": recipe}
	seed, err := load().ObjectPolicyWithNewRoles("Proposal", defs)
	if err != nil {
		t.Fatal(err)
	}
	files[path].Data = seed
	active := load()
	p, _ := active.ObjectACL("Proposal")
	if len(p.Grants) != 9 || slices.ContainsFunc(p.Grants, func(g RoleGrant) bool { return g.RoleID != id }) {
		t.Fatalf("new role must inherit the original template; got %s", seed)
	}
	p.Grants = []RoleGrant{}
	deny, err := active.ACLOverride("Proposal", p)
	if err != nil {
		t.Fatal(err)
	}
	if policyMembers(t, deny) != `{"sales":{}}` {
		t.Fatalf("empty role removed: %s", deny)
	}
	files[path].Data = deny
	replay, err := load().ObjectPolicyWithNewRoles("Proposal", defs)
	if err != nil || string(replay) != string(deny) {
		t.Fatalf("retry changed explicit deny: %s %v", replay, err)
	}
}

func TestDefinitionSaveCanOnlyInstallCanonicalTemplateForNewRole(t *testing.T) {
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
	if !load(files).HasSameACLOverrides(prior) {
		t.Fatal("definition save rejected exact template clone")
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
