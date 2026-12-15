package records

import (
	"encoding/json"
	"reflect"
	"strings"
	"sync"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

func testCatalog(t *testing.T) *metadata.Catalog {
	t.Helper()
	catalog, err := metadata.Load(resources.Factory(), fstest.MapFS{
		"definition/field-types/lines.json": {Data: []byte(`{"collection":true,"attributes":[{"role":"unit","suffix":"Unit","kind":"text","storage":"column"},{"role":"count","suffix":"Count","kind":"integer","storage":"column"}]}`)},
		"definition/objects/Ticket.json":    {Data: []byte(`{"fields":{"summary":{"type":"rollup"},"picture":{"type":"image"},"urls":{"type":"multi_url"},"amount":{"type":"currency"},"watchers":{"type":"relation_many"},"related":{"type":"parent_many"},"owner":{"type":"parent"},"lines":{"type":"lines"},"secret":{"type":"short_text","settings":{"hidden":true}},"token":{"type":"short_text"}},"relations":{"watchers":{"targets":["User"]},"related":{"targets":["User","Ticket"]},"owner":{"targets":["User","Ticket"]}}}`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	// A factory-owned field can carry this setting; the source loader correctly
	// refuses an instance request to grant or replace the credential marker.
	defs := catalog.Definitions()
	ticket := defs.Objects["Ticket"]
	ticket.Fields["token"] = metadata.Field{Type: "short_text", Settings: map[string]json.RawMessage{"access": json.RawMessage(`"credential"`)}}
	catalog, err = metadata.Compile(defs)
	if err != nil {
		t.Fatal(err)
	}
	return catalog
}

func testProjector(t *testing.T) *Projector { t.Helper(); return NewProjector(testCatalog(t)) }

const firstID = "7fe7314b-e496-45d2-8b2f-b60e445db0d1"
const secondID = "b47b8da4-800e-43b4-9fab-85261ab77aad"

func TestProjectionPreservesPairedValuesAndScalarCollections(t *testing.T) {
	p := testProjector(t)
	input := AuthorizedValues{
		"amount":   {{"value": "12.50", "currency": "EUR"}},
		"owner":    {{"id": firstID, "type": "Ticket", "name": "Ticket A"}},
		"related":  {{"id": secondID, "type": "User", "name": "Ana"}, {"id": firstID, "type": "Ticket", "name": "Ticket A"}},
		"watchers": {{"id": firstID, "name": "Ada"}},
		"urls":     {{"value": "https://b.example"}, {"value": "https://a.example"}},
		"lines":    {{"unit": "pair", "count": 2}, {"unit": "item", "count": 8}},
	}
	got, err := p.Project("Ticket", input)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"amountCurrency":"EUR","amountValue":"12.50","lines":[{"count":2,"unit":"pair"},{"count":8,"unit":"item"}],"ownerId":"7fe7314b-e496-45d2-8b2f-b60e445db0d1","ownerName":"Ticket A","ownerParentType":"Ticket","related":[{"id":"b47b8da4-800e-43b4-9fab-85261ab77aad","name":"Ana","parentType":"User"},{"id":"7fe7314b-e496-45d2-8b2f-b60e445db0d1","name":"Ticket A","parentType":"Ticket"}],"urls":["https://b.example","https://a.example"],"watchers":[{"id":"7fe7314b-e496-45d2-8b2f-b60e445db0d1","name":"Ada"}]}`
	wire, err := json.Marshal(got)
	if err != nil || string(wire) != want {
		t.Fatalf("projection = %s (%v)", wire, err)
	}
}

func TestProjectionPreservesOmissionNullAndEmptyCollection(t *testing.T) {
	got, err := testProjector(t).Project("Ticket", AuthorizedValues{"owner": nil, "related": nil})
	want := map[string]any{"ownerId": nil, "ownerName": nil, "ownerParentType": nil, "related": []any{}}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("got %#v (%v)", got, err)
	}
}

func TestProjectionRejectsIncompleteExtraOrUnauthorizedValues(t *testing.T) {
	p := testProjector(t)
	for _, tc := range []struct {
		name, object string
		fields       AuthorizedValues
	}{
		{"unknown object", "Missing", nil},
		{"unknown field", "Ticket", AuthorizedValues{"accessToken": {{"value": "secret marker"}}}},
		{"hidden field", "Ticket", AuthorizedValues{"secret": {{"value": "secret marker"}}}},
		{"credential service field", "User", AuthorizedValues{"name": {{"value": "Ana"}}, "passwordHash": {{"value": "secret marker"}}}},
		{"credential access marker", "Ticket", AuthorizedValues{"token": {{"value": "secret marker"}}}},
		{"incomplete tuple", "Ticket", AuthorizedValues{"related": {{"id": firstID, "name": "Ana"}}}},
		{"extra role", "Ticket", AuthorizedValues{"amount": {{"value": "1", "currency": "USD", "token": "secret marker"}}}},
		{"wrong role type", "Ticket", AuthorizedValues{"related": {{"id": firstID, "name": map[string]string{"value": "secret marker"}, "type": "User"}}}},
		{"empty relation identity", "Ticket", AuthorizedValues{"owner": {{"id": "", "name": "Ana", "type": "Ticket"}}}},
		{"invalid JSON number for integer", "Ticket", AuthorizedValues{"lines": {{"unit": "each", "count": json.Number("+1")}}}},
		{"unknown target object", "Ticket", AuthorizedValues{"owner": {{"id": firstID, "name": "Ana", "type": "Unknown"}}}},
		{"array stored under scalar element", "Ticket", AuthorizedValues{"urls": {{"value": []string{"https://example.test"}}}}},
		{"too many single values", "Ticket", AuthorizedValues{"amount": {{"value": "1", "currency": "USD"}, {"value": "2", "currency": "EUR"}}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := p.Project(tc.object, tc.fields)
			if err == nil || got != nil {
				t.Fatalf("invalid input published %#v (%v)", got, err)
			}
			if strings.Contains(err.Error(), "secret marker") {
				t.Fatal("diagnostic disclosed value")
			}
		})
	}
}

func TestProjectionOnlyPublishesDetachedJSONData(t *testing.T) {
	p := testProjector(t)
	input := map[string]any{"filename": "preview", "tags": []any{"original"}, "empty": []any(nil), "details": map[string]any(nil)}
	got, err := p.Project("Ticket", AuthorizedValues{"picture": {{"value": input}}})
	if err != nil {
		t.Fatal(err)
	}
	input["filename"] = "changed"
	input["tags"].([]any)[0] = "changed"
	raw, err := json.Marshal(got)
	if err != nil || string(raw) != `{"picture":{"details":null,"empty":null,"filename":"preview","tags":["original"]}}` {
		t.Fatalf("JSON data escaped its read snapshot: %s (%v)", raw, err)
	}
	// A later reader must open a deliberate DTO boundary before returning private Go structs.
	for _, unsafe := range []any{struct{ PasswordHash string }{"secret marker"}, make(chan string), json.Number("no")} {
		if out, err := p.Project("Ticket", AuthorizedValues{"picture": {{"value": unsafe}}}); err == nil || out != nil {
			t.Fatal("non-JSON value escaped as wire data")
		}
	}
}

func TestProjectionHonorsIndependentSystemUseForFieldsAndAttributes(t *testing.T) {
	defs := testCatalog(t).Definitions()
	user := defs.Protection["objects/User"]
	kind := user.Fields["userType"]
	kind.Use = &metadata.UseAccess{Filterable: true}
	user.Fields["userType"] = kind
	for key, rule := range map[string]string{
		"field-types/lines":       `{"use":{"visible":false,"filterable":true,"calculable":true}}`,
		"field-types/parent_many": `{"use":{"visible":true,"filterable":true,"calculable":true},"attributes":{"name":{"use":{"visible":false,"filterable":true}},"type":{"use":{"visible":false,"calculable":true}}}}`,
		"field-types/parent":      `{"use":{"visible":true},"attributes":{"id":{"use":{"visible":false}}}}`,
		"field-types/multi_url":   `{"use":{"visible":true},"attributes":{"value":{"use":{"visible":false}}}}`,
	} {
		var policy metadata.ManagerProtection
		if err := json.Unmarshal([]byte(rule), &policy); err != nil {
			t.Fatal(err)
		}
		defs.Protection[key] = policy
	}
	c, err := metadata.Compile(defs)
	if err != nil {
		t.Fatal(err)
	}
	if use := c.FieldUse("Ticket", "lines"); use.Visible || !use.Filterable || !use.Calculable {
		t.Fatalf("fixture field use: %+v", use)
	}
	p := NewProjector(c)
	got, err := p.Project("Ticket", AuthorizedValues{"related": {{"id": firstID}, {"id": secondID}}, "owner": nil})
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(got)
	if err != nil || string(raw) != `{"ownerName":null,"ownerParentType":null,"related":[{"id":"7fe7314b-e496-45d2-8b2f-b60e445db0d1"},{"id":"b47b8da4-800e-43b4-9fab-85261ab77aad"}]}` {
		t.Fatalf("hidden roles or incorrect tuple shape: %s (%v)", raw, err)
	}
	for _, tc := range []struct {
		object string
		values AuthorizedValues
	}{
		{"Ticket", AuthorizedValues{"related": {{"id": firstID, "name": "secret marker"}}}},
		{"Ticket", AuthorizedValues{"owner": {{"id": firstID, "type": "Ticket", "name": "Ticket A"}}}},
		{"Ticket", AuthorizedValues{"urls": nil}},
		{"Ticket", AuthorizedValues{"lines": nil}},
		{"User", AuthorizedValues{"userType": {{"value": "system"}}}},
	} {
		out, err := p.Project(tc.object, tc.values)
		if out != nil || err == nil {
			t.Fatalf("hidden data returned: %#v", out)
		}
	}
}

func TestSystemFieldRecordAccess(t *testing.T) {
	c, err := metadata.LoadWithRoleKeys(resources.Factory(), fstest.MapFS{
		"acl/objects/User.json": {Data: []byte(`{"reader":{"read":{"all":{"fieldAccess":{"userType":false}}}}}`)},
		"acl/admin/crm.json":    {Data: []byte(`{"reader":{"read":{}}}`)},
	}, metadata.RoleKeys{"reader": firstID})
	if err != nil {
		t.Fatal(err)
	}
	for object, keys := range map[string][]string{
		"User": {"userType", "createdBy", "createdAt", "updatedBy", "updatedAt"},
		"Task": {"importedCompletedAt", "importedCrmRoot", "importedWorkflowStatus", "importedRollUpDueDate", "importedLocation", "importedLocationObject"},
	} {
		for _, key := range keys {
			for _, actor := range []access.Principal{{}, {KeyID: secondID}} {
				if !ReadableField(c, actor, object, key) || WritableField(c, actor, object, key, true) || WritableField(c, actor, object, key, false) {
					t.Errorf("expected read-only field %s.%s", object, key)
				}
			}
		}
	}
	user := AuthorizedValues{"name": {{"value": "Ana"}}, "userType": {{"value": "user"}}}
	projector := NewProjector(c)
	if got, err := projector.Project("User", user); err != nil || got["userType"] != "user" {
		t.Fatal("missing authorized user type", got, err)
	}
	policy, ok := c.RecordPermissions("User", access.Membership{Roles: map[string]bool{firstID: true}})
	if !ok {
		t.Fatal("missing reader role")
	}
	var row Row
	err = projector.ProjectRow(&row, "User", user, func(field, attribute string) bool {
		return policy.PermitsValue("read", metadata.ScopeAll, field, attribute)
	})
	if err != nil || !reflect.DeepEqual(row.Values, map[string]any{"name": "Ana"}) {
		t.Fatal("system field escaped the reader's field ACL", row.Values, err)
	}
}

func TestProjectionChecksObjectVisibilityWithoutUsingNavigationAsAuthorization(t *testing.T) {
	d := testCatalog(t).Definitions()
	user := d.Protection["objects/User"]
	user.ObjectUse = &metadata.ObjectUseAccess{Visible: false, Navigation: false, Relatable: true}
	d.Protection["objects/User"] = user
	c, err := metadata.Compile(d)
	if err != nil {
		t.Fatal(err)
	}
	p := NewProjector(c)
	if out, err := p.Project("User", nil); err == nil || out != nil {
		t.Fatal("hidden object projected")
	}
	got, err := p.Project("Ticket", AuthorizedValues{"owner": {{"id": firstID, "type": "User", "name": "Ana"}}})
	if err != nil || got["ownerName"] != "Ana" || got["ownerParentType"] != "User" {
		t.Fatalf("authorized link to target disappeared: %v (%v)", got, err)
	}
}

func TestUnresolvedResultCannotBeProjected(t *testing.T) {
	p := testProjector(t)
	for _, values := range []AuthorizedValues{{"summary": nil}, {"summary": {{"value": nil}}}, {"summary": {{"value": 42}}}} {
		if _, err := p.Project("Ticket", values); err == nil {
			t.Fatal("unresolved result exposed", values)
		}
	}
}

// The same catalog and field bindings serve all readers. Only the membership
// and the row's relationship to that reader change between these projections.
func TestConcurrentRowProjectionsRespectCallerAndOwnership(t *testing.T) {
	const sales = firstID
	const trusted = secondID
	catalog, err := metadata.LoadWithRoleKeys(resources.Factory(), fstest.MapFS{
		"definition/objects/Order.json": {Data: []byte(`{"fields":{"amount":{"type":"currency"},"reference":{"type":"short_text","settings":{"protected":true}}}}`)},
		"acl/admin/crm.json":            {Data: []byte(`{"sales":{"read":{}}}`)},
		"acl/objects/Order.json": {Data: []byte(`{
            "sales":{"read":{"all":{"fieldAccess":{"amount":"own"}}}},
            "trusted":{"protected_fields":{"all":{}}}
        }`)},
	}, metadata.RoleKeys{"sales": sales, "trusted": trusted})
	if err != nil {
		t.Fatal(err)
	}
	projector := NewProjector(catalog)
	input := AuthorizedValues{
		"name":      {{"value": "Order"}},
		"amount":    {{"value": "12.50", "currency": "EUR"}},
		"reference": {{"value": "internal"}},
	}
	start := make(chan struct{})
	var ready, done sync.WaitGroup
	for _, tc := range []struct {
		name           string
		own, protected bool
		want           map[string]any
	}{
		{"reader", false, false, map[string]any{"name": "Order"}},
		{"owner", true, false, map[string]any{"name": "Order", "amountValue": "12.50", "amountCurrency": "EUR"}},
		{"trusted reader", false, true, map[string]any{"name": "Order", "reference": "internal"}},
		{"trusted owner", true, true, map[string]any{"name": "Order", "reference": "internal", "amountValue": "12.50", "amountCurrency": "EUR"}},
	} {
		ready.Add(1)
		done.Go(func() {
			actor := access.Membership{Roles: map[string]bool{sales: true, trusted: tc.protected}}
			matched := metadata.ScopeAll
			if tc.own {
				matched |= metadata.ScopeOwn
			}
			ready.Done()
			<-start
			policy, ok := catalog.RecordPermissions("Order", actor)
			if !ok || !policy.Permits("read", matched, "") {
				t.Errorf("%s cannot read order", tc.name)
				return
			}
			var row Row
			err := projector.ProjectRow(&row, "Order", input, func(field, attribute string) bool {
				return policy.PermitsValue("read", matched, field, attribute)
			})
			if err != nil || !reflect.DeepEqual(row.Values, tc.want) {
				t.Errorf("%s got %#v (%v), want %#v", tc.name, row.Values, err, tc.want)
			}
		})
	}
	ready.Wait()
	close(start)
	done.Wait()
}
