package metadata

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/resources"
)

const oneGroupRelation = `{"fields":{"teams":{"type":"relation_many"}},"relations":{"teams":{"targets":["Group"]}}}`
const twoGroupRelations = `{"fields":{"teams":{"type":"relation_many"},"operators":{"type":"relation"}},"relations":{"teams":{"targets":["Group"]},"operators":{"targets":["Group"]}}}`

func TestGroupScopeRequiresAnOwnershipBinding(t *testing.T) {
	factory := resources.Factory()
	c, err := Load(factory, sourceFiles(map[string]string{"definition/objects/Proposal.json": oneGroupRelation, "definition/objects/Note.json": `{}`}))
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		object  string
		offered bool
	}{{"Proposal", false}, {"Note", false}, {"User", false}, {"Role", false}, {"Group", false}} {
		p, _ := c.ObjectACL(tc.object)
		if got := slices.Contains(p.AvailableScopes, "group"); got != tc.offered || p.GroupField != "" {
			t.Errorf("%s: offered=%t, selected=%q", tc.object, got, p.GroupField)
		}
		want := ""
		if tc.object == "Proposal" || tc.object == "Note" {
			want = `{"$ownerField":"createdBy"}`
		}
		if delta, err := c.ACLOverride(tc.object, p); err != nil || policyMembers(t, delta) != want {
			t.Errorf("%s gained an unsolicited ACL override: %s (%v)", tc.object, delta, err)
		}
	}
}

func TestGroupScopeSelectingAndPinningTheRelation(t *testing.T) {
	const definition = "definition/objects/Proposal.json"
	file := ObjectACLPath("Proposal")
	factory := resources.Factory()
	for _, grant := range []string{
		`"read":{"group":{}}`,
		`"read":{"all":{"fieldAccess":{"name":"group"}}}`,
		`"read":{"all":{"attributeAccess":{"name":"group"}}}`,
	} {
		source := sourceFiles(map[string]string{definition: oneGroupRelation, file: `{"general":{` + grant + `}}`})
		c, err := Load(factory, source)
		if err != nil {
			t.Fatal(grant, err)
		}
		p, _ := c.ObjectACL("Proposal")
		if p.GroupField != "teams" {
			t.Fatalf("%s: got groupField %q", grant, p.GroupField)
		}
		p.GroupField = "" // the client may submit only its requested grant
		delta, err := c.ACLOverride("Proposal", p)
		if err != nil || !strings.Contains(string(delta), `"$groupField":"teams"`) {
			t.Fatalf("save did not pin the eligible relation: %s (%v)", delta, err)
		}
		source[definition].Data = []byte(twoGroupRelations)
		if _, err := Load(factory, source); err == nil || !strings.Contains(err.Error(), "groupField") || !strings.Contains(err.Error(), "teams") || !strings.Contains(err.Error(), "operators") {
			t.Fatalf("ambiguous %s was not explained: %v", grant, err)
		}
		source[file] = &fstest.MapFile{Data: delta}
		next, err := Load(factory, source)
		if err != nil {
			t.Fatal(err)
		}
		p, _ = next.ObjectACL("Proposal")
		if p.GroupField != "teams" {
			t.Fatal("new relation redirected an existing grant", p)
		}
		p.GroupField = ""
		same, err := next.ACLOverride("Proposal", p)
		if err != nil || string(same) != string(delta) {
			t.Fatalf("previous selection was lost: %s, %v", same, err)
		}
		p.GroupField = "operators"
		switched, err := next.ACLOverride("Proposal", p)
		if err != nil || !strings.Contains(string(switched), `"$groupField":"operators"`) {
			t.Fatalf("explicit switch lost: %s, %v", switched, err)
		}
		p.GroupField = "missing"
		if _, err := next.ACLOverride("Proposal", p); err == nil {
			t.Fatal("accepted a missing selected relation")
		}
		source[definition].Data = []byte(`{}`)
		if _, err := Load(factory, source); err == nil {
			t.Fatal("disappearing selected relation accepted")
		}
	}
}

func TestFirstGroupSaveValidatesCandidatesAndSupportsInverseEdges(t *testing.T) {
	factory := resources.Factory()
	for _, tc := range []struct {
		label, object, definition, selected, want string
	}{
		{"no group relation", "Proposal", `{}`, "", ""},
		{"unique forward edge", "Proposal", oneGroupRelation, "", "teams"},
		{"unique inverse edge", "Role", `{}`, "", "groups"},
		{"ambiguous", "Proposal", twoGroupRelations, "", ""},
		{"explicit among candidates", "Proposal", twoGroupRelations, "operators", "operators"},
	} {
		t.Run(tc.label, func(t *testing.T) {
			custom := sourceFiles(map[string]string{"definition/objects/Proposal.json": tc.definition})
			c, err := Load(factory, custom)
			if err != nil {
				t.Fatal(err)
			}
			p, _ := c.ObjectACL(tc.object)
			p.GroupField = tc.selected
			p.Grants = append(p.Grants, RoleGrant{RoleID: GeneralRoleID, Action: "read", Scope: "group"})
			delta, err := c.ACLOverride(tc.object, p)
			if tc.want == "" {
				if err == nil {
					t.Fatal("saved group grant without a unique binding", string(delta))
				}
				return
			}
			if err != nil || !strings.Contains(string(delta), `"$groupField":"`+tc.want+`"`) {
				t.Fatal("did not persist chosen relation", string(delta), err)
			}
			custom[ObjectACLPath(tc.object)] = &fstest.MapFile{Data: delta}
			active, err := Load(factory, custom)
			if err != nil {
				t.Fatal(err)
			}
			d, _ := active.RecordACL(tc.object, map[string]bool{GeneralRoleID: true})
			if d.GroupField != tc.want {
				t.Fatal("effective relation differs on reload", d)
			}
		})
	}
}

func TestGroupScopeExcludesReverseForeignKeyAndHiddenGroupRelations(t *testing.T) {
	factory := aclFactoryFiles(t)
	// The Group owns a single foreign key pointing to Invoice. Its reverse
	// projection looks like a collection but it has no many-to-many edge.
	group := factory["definition/objects/Group.json"]
	var groupDefinition Object
	if err := json.Unmarshal(group.Data, &groupDefinition); err != nil {
		t.Fatal(err)
	}
	groupDefinition.Fields["invoice"] = Field{Type: "relation"}
	groupDefinition.Relations["invoice"] = Relation{Targets: []string{"Invoice"}}
	var err error
	group.Data, err = json.Marshal(groupDefinition)
	if err != nil {
		t.Fatal(err)
	}
	factory["definition/objects/Invoice.json"].Data = []byte(`{"fields":{"amount":{"type":"currency"},"teams":{"type":"relation_many"},"internalTeam":{"type":"relation","settings":{"hidden":true}}},"relations":{"teams":{"targets":["Group"],"inverseOf":"invoice"},"internalTeam":{"targets":["Group"]}}}`)
	c, err := Load(factory, nil)
	if err != nil {
		t.Fatal(err)
	}
	p, _ := c.ObjectACL("Invoice")
	if slices.Contains(p.AvailableScopes, "group") || c.ValidScopeField("Invoice", "teams", "Group") || c.ValidScopeField("Invoice", "internalTeam", "Group") {
		t.Fatal("unsupported relation offered", p)
	}
}

func TestLegacyOwnershipSettingsReflectSelectedRelations(t *testing.T) {
	c, err := Load(resources.Factory(), sourceFiles(map[string]string{
		"definition/objects/Proposal.json": `{"fields":{"editor":{"type":"relation"},"teams":{"type":"relation_many"},"other":{"type":"relation"}},"relations":{"editor":{"targets":["User"]},"teams":{"targets":["Group"]},"other":{"targets":["Group"]}}}`,
		ObjectACLPath("Proposal"):          `{"$ownerField":"editor","$groupField":"teams","general":{"read":{"group":{}}}}`,
	}))
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range c.ManagerView().Objects {
		if item.Key != "Proposal" {
			continue
		}
		for _, path := range []string{"/settings/assigneeEnabled", "/settings/groupEnabled"} {
			if !slices.ContainsFunc(item.Properties, func(p ManagerProperty) bool { return p.Path == path && p.Editable && string(p.Value) == "true" }) {
				t.Errorf("%s does not reflect the legacy binding", path)
			}
		}
	}
}
