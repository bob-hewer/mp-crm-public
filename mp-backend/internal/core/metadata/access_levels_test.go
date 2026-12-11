package metadata

import (
	"bytes"
	"encoding/json"
	"testing"
)

func TestACLAcceptsScopedFieldAccessOnMatchingRows(t *testing.T) {
	factory := aclFactoryFiles(t)
	override := sourceFiles(map[string]string{ObjectACLPath("Invoice"): `{"sales":{"read":{"all":{"fieldAccess":{"amount":"own"},"attributeAccess":{"amountCurrency":"all","amountValue":"none"}}}}}`})
	c, err := LoadWithRoleKeys(factory, override, RoleKeys{"sales": roleKey})
	if err != nil {
		t.Fatal(err)
	}
	p, _ := c.RecordACL("Invoice", map[string]bool{roleKey: true})
	d := RecordAccess{ObjectACL: p}
	if !d.Permits("read", ScopeAll, "") || d.PermitsValue("read", ScopeAll, "amount", "amountCurrency") ||
		!d.PermitsValue("read", ScopeAll|ScopeOwn, "amount", "amountCurrency") || d.PermitsValue("read", AnyScope, "amount", "amountValue") {
		t.Fatal("field or attribute escaped its parent row or field")
	}
}

func TestBooleanAccessLevelsPreserveReceiptAndPublishStrings(t *testing.T) {
	factory := aclFactoryFiles(t)
	legacy := sourceFiles(map[string]string{ObjectACLPath("Invoice"): `{"grants":{"` + readKey + `":{"fieldAccess":{"amount":true}}}}`})
	c, err := LoadWithRoleKeys(factory, legacy, RoleKeys{"sales": roleKey})
	if err != nil {
		t.Fatal(err)
	}
	p, _ := c.ObjectACL("Invoice")
	wire, err := json.Marshal(p)
	if err != nil || !bytes.Contains(wire, []byte(`"amount":"all"`)) || !bytes.Contains(wire, []byte(`"amountCurrency":"none"`)) {
		t.Fatal("administrative response did not use level names", string(wire), err)
	}
	if got, err := c.ACLOverride("Invoice", p); err != nil || policyMembers(t, got) != `{"sales":{"delete":{"all":{}},"read":{"all":{"attributeAccess":{"amountCurrency":"none"},"fieldAccess":{"amount":"all","name":"none"}}}}}` {
		t.Fatal("file output must also use level names", string(got), err)
	}
}

// The expected bytes are the pre-upgrade serialization covered by existing
// receipts. This check is independent of future factory objects and defaults.
func TestAuthorizationDigestRetainsPriorBooleanEncoding(t *testing.T) {
	c := Catalog{policies: map[string]ObjectACL{"Invoice": {OwnerField: "owner", Grants: []RoleGrant{
		{RoleID: roleKey, Action: "read", Scope: "all", Fields: []string{}, FieldAccess: map[string]AccessLevel{"name": AccessAll}, AttributeAccess: map[string]AccessLevel{"amountCurrency": AccessNone}},
	}}}, resourcePolicies: resourcePolicies{}}
	want := `{"objects":{"Invoice":{"ownerField":"owner","grants":[{"roleId":"` + roleKey + `","action":"read","scope":"all","fields":[],"fieldAccess":{"name":true},"attributeAccess":{"amountCurrency":false}}]}},"resources":{}}`
	got, err := c.aclReceiptBytes()
	if err != nil || string(got) != want {
		t.Fatalf("incompatible receipt: %s (%v)", got, err)
	}
	c.policies["Invoice"].Grants[0].FieldAccess["name"] = AccessOwn
	if next, err := c.aclReceiptBytes(); err != nil || bytes.Equal(got, next) || !bytes.Contains(next, []byte(`"name":"own"`)) {
		t.Fatal("own exception failed to change the publication", string(next), err)
	}
}

func TestIndependentGrantsAccumulateAfterMatchingRowFieldAndAttribute(t *testing.T) {
	d := RecordAccess{ObjectACL: ObjectACL{Grants: []RoleGrant{
		{Action: "read", Scope: "all", Fields: []string{}, FieldAccess: map[string]AccessLevel{"amount": AccessOwn, "name": AccessNone}, AttributeAccess: map[string]AccessLevel{"amountValue": AccessGroup, "name": AccessAll}},
		{Action: "read", Scope: "group", Fields: []string{"name"}},
		{Action: "update", Scope: "own", AttributeAccess: map[string]AccessLevel{"amountValue": AccessGroup}},
	}}}
	if d.Scopes("read") != AnyScope || d.RequiredScopes("read") != AnyScope ||
		d.Scopes("update") != ScopeOwn || d.RequiredScopes("update") != ScopeOwn|ScopeGroup ||
		d.RequiredScopes("delete") != 0 {
		t.Fatal("nested value predicates leaked to row admission or another action")
	}
	for _, tc := range []struct {
		label, action string
		matched       RowScopes
		field, attr   string
		want          bool
	}{
		{"row visible", "read", ScopeAll, "", "", true},
		{"field requires own", "read", ScopeAll, "amount", "", false},
		{"ordinary attribute inherits", "read", ScopeAll | ScopeOwn, "amount", "amountCurrency", true},
		{"group attribute includes own", "read", ScopeAll | ScopeOwn, "amount", "amountValue", true},
		{"attribute may not reopen unowned field", "read", ScopeAll | ScopeGroup, "amount", "amountValue", false},
		{"own field and group attribute", "read", AnyScope, "amount", "amountValue", true},
		{"independent group grant admits owner", "read", ScopeAll | ScopeOwn, "name", "name", true},
		{"independent grant allows same value", "read", ScopeAll | ScopeGroup, "name", "name", true},
		{"cannot reopen unowned row", "update", ScopeAll | ScopeGroup, "amount", "amountValue", false},
		{"matching write", "update", AnyScope, "amount", "amountValue", true},
	} {
		t.Run(tc.label, func(t *testing.T) {
			if got := d.PermitsValue(tc.action, tc.matched, tc.field, tc.attr); got != tc.want {
				t.Errorf("got %t, want %t", got, tc.want)
			}
		})
	}
}

func TestFieldAndAttributeLevelsValidateNamesAndOwnership(t *testing.T) {
	factory := aclFactoryFiles(t)
	for _, body := range []string{
		`{"general":{"read":{"all":{"fieldAccess":{"name":"group"}}}}}`,
		`{"general":{"read":{"all":{"attributeAccess":{"name":"group"}}}}}`,
		`{"general":{"read":{"all":{"attributeAccess":{"name":"inherited"}}}}}`,
		`{"general":{"read":{"all":{"fieldAccess":{"name":17}}}}}`,
		`{"general":{"delete":{"own":{"fieldAccess":{"name":"own"}}}}}`,
	} {
		if c, err := Load(factory, sourceFiles(map[string]string{ObjectACLPath("Invoice"): body})); err == nil || c != nil {
			t.Errorf("accepted %s", body)
		}
	}
	// The immutable creator remains an ownership predicate with no additional assignee field.
	withoutAssignee := sourceFiles(map[string]string{ObjectACLPath("Invoice"): `{"$ownerField":null,"general":{"read":{"all":{"attributeAccess":{"name":"own"}}}}}`})
	if _, err := Load(factory, withoutAssignee); err != nil {
		t.Fatalf("creator-only ACL: %v", err)
	}
	for _, input := range []string{`null`, `"inherit"`, `"all "`, `0`, `{}`} {
		var p ObjectACL
		if err := json.Unmarshal([]byte(`{"grants":[{"fieldAccess":{"name":`+input+`}}]}`), &p); err == nil {
			t.Errorf("accepted explicit invalid access level %s", input)
		}
	}
}

func TestPublishedGroupLevelRoundTripsWithItsRealRelation(t *testing.T) {
	factory := aclFactoryFiles(t)
	factory["definition/objects/Invoice.json"].Data = []byte(`{"fields":{"amount":{"type":"currency"},"teams":{"type":"relation_many"}},"relations":{"teams":{"targets":["Group"]}}}`)
	roles := RoleKeys{"sales": roleKey}
	patch := `{"$groupField":"teams","sales":{"read":{"all":{"attributeAccess":{"amountValue":"group"},"fieldAccess":{"amount":"own"}}}}}`
	c, err := LoadWithRoleKeys(factory, sourceFiles(map[string]string{ObjectACLPath("Invoice"): patch}), roles)
	if err != nil {
		t.Fatal(err)
	}
	p, _ := c.RecordACL("Invoice", map[string]bool{roleKey: true})
	d := RecordAccess{ObjectACL: p}
	if d.RequiredScopes("read") != AnyScope || d.Scopes("read") != ScopeAll || !d.PermitsValue("read", ScopeAll|ScopeOwn, "amount", "amountValue") || !d.PermitsValue("read", AnyScope, "amount", "amountValue") {
		t.Fatal("group level did not apply on the configured relation", p)
	}
	complete, _ := c.ObjectACL("Invoice")
	next, err := c.ACLOverride("Invoice", complete)
	if err != nil || policyMembers(t, next) != `{"$groupField":"teams","sales":{"delete":{"all":{}},"read":{"all":{"attributeAccess":{"amountCurrency":"none","amountValue":"group"},"fieldAccess":{"amount":"own","name":"none"}}}}}` {
		t.Fatal("group and own levels did not survive a full save", string(next), err)
	}
}

// A process running the previous row predicates must not replay or serve a
// response under the same fingerprint when these grants have changed meaning.
func TestRowScopeSemanticsInAuthorizationReceipt(t *testing.T) {
	for _, tc := range []struct {
		label, owner, scope string
		field               AccessLevel
		changed             bool
	}{
		{"creator only", "createdBy", "own", "", false},
		{"all rows", "responsible", "all", "", false},
		{"creator or responsible", "responsible", "own", "", true},
		{"group includes own", "createdBy", "group", "", true},
		{"group field includes own", "createdBy", "all", AccessGroup, true},
		{"owned attribute includes creator", "responsible", "all", AccessOwn, true},
	} {
		t.Run(tc.label, func(t *testing.T) {
			grant := RoleGrant{RoleID: roleKey, Action: "read", Scope: tc.scope}
			if tc.field != "" {
				grant.AttributeAccess = map[string]AccessLevel{"amountValue": tc.field}
			}
			c := Catalog{policies: map[string]ObjectACL{"Invoice": {OwnerField: tc.owner, GroupField: "teams", Grants: []RoleGrant{grant}}}}
			raw, err := c.aclReceiptBytes()
			if err != nil {
				t.Fatal(err)
			}
			var receipt struct{ RowOwnership string }
			if err = json.Unmarshal(raw, &receipt); err != nil || (receipt.RowOwnership != "") != tc.changed {
				t.Fatalf("ownership fingerprint: %s (%v)", raw, err)
			}
		})
	}
}
