package instance

import (
	"encoding/json"
	"slices"
	"testing"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
)

func TestStandardLinks(t *testing.T) {
	f := calendarFixture(t)
	save := func(docs map[string]json.RawMessage) *metadata.Catalog {
		t.Helper()
		preview, err := f.service.PreviewObjects(t.Context(), f.accepted, docs)
		if err != nil {
			t.Fatal(err)
		}
		rev, err := f.service.SubmitAs(t.Context(), access.Principal{}, f.accepted, docs)
		if err != nil || rev != preview.Digest() {
			t.Fatal("publication differs from preview", err)
		}
		return f.service.Snapshot()
	}
	c := save(map[string]json.RawMessage{
		"Deal":    json.RawMessage(`{"settings":{"teamEnabled":true,"contactEnabled":true,"contactsEnabled":true,"contactTargets":["Person","Company"]}}`),
		"Person":  json.RawMessage(`{"settings":{"objectType":"contact"}}`),
		"Company": json.RawMessage(`{"settings":{"objectType":"contact"}}`),
	})
	acl, _ := c.RecordACL("Deal", nil)
	if acl.AssigneeField() != "" || acl.GroupField != "" {
		t.Fatal("team granted ownership")
	}
	o := c.Definitions().Objects["Deal"]
	for key, typ := range map[string]string{"team": "relation_many", "contact": "parent", "contacts": "parent_many"} {
		targets := []string{"Company", "Person"}
		if key == "team" {
			targets = []string{"User"}
		}
		if o.Fields[key].Type != typ || !slices.Equal(o.Relations[key].Targets, targets) || c.FieldSetting("Deal", key, "/relation").Editable || c.FieldSetting("Deal", key, "/relation/targets").Editable {
			t.Fatal("invalid standard link", key)
		}
	}
	if !c.PairedContacts("Deal") {
		t.Fatal("paired contacts not recognized")
	}
	off := save(map[string]json.RawMessage{"Deal": json.RawMessage(`{"settings":{"contactsEnabled":false,"teamEnabled":false}}`)})
	if off.PairedContacts("Deal") || off.FieldUse("Deal", "contacts").Visible || off.FieldUse("Deal", "team").Visible || !off.FieldUse("Deal", "contact").Visible {
		t.Fatal("switches are not independent")
	}
	on := save(map[string]json.RawMessage{"Deal": json.RawMessage(`{"settings":{"contactsEnabled":true,"teamEnabled":true}}`)})
	if !on.PairedContacts("Deal") || !on.FieldUse("Deal", "contacts").Visible || !on.FieldUse("Deal", "team").Visible {
		t.Fatal("failed to restore links")
	}
}

func TestStandardLinkTargets(t *testing.T) {
	f := calendarFixture(t)
	docs := map[string]json.RawMessage{
		"Deal":   json.RawMessage(`{"settings":{"contactEnabled":true,"contactTargets":["Person"]}}`),
		"Person": json.RawMessage(`{"settings":{"objectType":"contact"}}`),
	}
	if _, err := f.service.SubmitAs(t.Context(), access.Principal{}, f.accepted, docs); err != nil {
		t.Fatal(err)
	}
	reject := func(name, doc string) {
		t.Helper()
		if _, err := f.service.PreviewObjects(t.Context(), f.accepted, map[string]json.RawMessage{name: json.RawMessage(doc)}); err == nil {
			t.Errorf("accepted %s %s", name, doc)
		}
	}
	reject("Person", `{"settings":{"objectType":"basic"}}`)
	reject("Person", `{"settings":{"archived":true}}`)
	reject("Deal", `{"settings":{"contactTargets":["User"]}}`)
	reject("Deal", `{"settings":{"contactTargets":["Person","Person"]}}`)
	reject("Deal", `{"settings":{"contactEnabled":true},"fields":{"contact":{"type":"parent"}},"relations":{"contact":{"targets":["User"]}}}`)
}

func TestStandardLinkCollision(t *testing.T) {
	f := calendarFixture(t)
	docs := map[string]json.RawMessage{
		"Deal":   json.RawMessage(`{"settings":{"contactsEnabled":false,"contactTargets":["Person"]},"fields":{"contacts":{"type":"short_text"},"teamIds":{"type":"short_text"}}}`),
		"Person": json.RawMessage(`{"settings":{"objectType":"contact"}}`),
	}
	if _, err := f.service.SubmitAs(t.Context(), access.Principal{}, f.accepted, docs); err != nil {
		t.Fatal(err)
	}
	c := f.service.Snapshot()
	props, _ := c.AvailableObjectSettings("Deal")
	if !slices.Contains(props["contactTargets"].Choices, "Person") || slices.Contains(props["contactTargets"].Choices, "Deal") || c.Definitions().Objects["Deal"].Settings["contactsEnabled"] != nil {
		t.Fatal("incorrect link settings")
	}
	for key, collision := range map[string]string{"contactsEnabled": "contacts", "teamEnabled": "teamIds"} {
		_, err := f.service.PreviewObjects(t.Context(), f.accepted, map[string]json.RawMessage{"Deal": json.RawMessage(`{"settings":{"` + key + `":true}}`)})
		if issue, ok := metadata.ObjectChangeIssue(err); !ok || issue.Code != "reserved_name" || issue.Field != collision {
			t.Fatal("existing field not protected", issue, err)
		}
	}
}
