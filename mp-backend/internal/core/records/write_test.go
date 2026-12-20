package records

import (
	"errors"
	"reflect"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

func TestDraftAndFlatWritableValues(t *testing.T) {
	c, e := metadata.Load(resources.Factory(), fstest.MapFS{"definition/objects/Invoice.json": {Data: []byte(`{"fields":{"name":{"type":"short_text","settings":{"required":true}},"cost":{"type":"currency"},"links":{"type":"parent_many"},"owner":{"type":"relation"}},"relations":{"links":{"targets":["Invoice","User"]},"owner":{"targets":["User"]}}}`)}})
	if e != nil {
		t.Fatal(e)
	}
	id := NewID()
	if !ValidID(id) || id == NewID() {
		t.Fatal("draft UUID not generated")
	}
	p := access.Principal{SubjectID: id}
	good := map[string]any{"name": "A", "costValue": "1234.5600", "costCurrency": "RUB", "links": []any{map[string]any{"id": id, "parentType": "Invoice"}}, "ownerId": id}
	got, err := DecodeValues(c, p, "Invoice", good, true)
	if err != nil || got.Columns["costValue"] != "1234.5600" || !reflect.DeepEqual(got.Relations["links"], []Ref{{Object: "Invoice", ID: id}}) {
		t.Fatal(got, err)
	}
	for _, bad := range []map[string]any{{}, {"name": "   "}, {"name": "A", "costCurrency": "RUB"}, {"name": "A", "costValue": nil, "costCurrency": "RUB"}, {"name": "A", "ownerName": "forged"}, {"name": "A", "ownerId": "invalid"}, {"name": "A", "createdAt": "2026-01-01"}, {"name": "A", "links": []any{map[string]any{"id": id, "parentType": "Unknown"}}}} {
		if _, err := DecodeValues(c, p, "Invoice", bad, true); err == nil {
			t.Errorf("accepted invalid values %v", bad)
		}
	}
	if _, err := DecodeValues(c, p, "Invoice", map[string]any{"name": nil}, false); !errors.Is(err, ErrInvalid) {
		t.Errorf("cleared required title %v", err)
	}
}

// A catalog can describe more shapes than the storage reader currently knows how
// to resolve. Supplying a role must never silently discard it on a related draft.
func TestUnresolvedStorageShapesCannotLoseData(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), fstest.MapFS{
		"definition/field-types/contact_role.json": {Data: []byte(`{"relation":"one","attributes":[{"role":"id","suffix":"Id","kind":"uuid","storage":"reference"},{"role":"name","suffix":"Name","kind":"text","storage":"derived"},{"role":"role","suffix":"Role","kind":"text","storage":"column"}]}`)},
		"definition/field-types/extra_label.json":  {Data: []byte(`{"attributes":[{"role":"value","suffix":"Value","kind":"text","storage":"column"},{"role":"label","suffix":"Label","kind":"text","storage":"derived"}]}`)},
		"definition/objects/Asset.json":            {Data: []byte(`{"fields":{"keeper":{"type":"contact_role"},"caption":{"type":"extra_label"}},"relations":{"keeper":{"targets":["User"]}}}`)}})
	if err != nil {
		t.Fatal(err)
	}
	p := access.Principal{SubjectID: NewID()}
	for _, key := range []string{"keeper", "caption"} {
		if ReadableField(c, p, "Asset", key) {
			t.Errorf("unresolved field %s would break record reads", key)
		}
	}
	for _, values := range []map[string]any{{"name": "test", "keeperId": NewID(), "keeperRole": "owner"}, {"name": "test", "captionValue": "note"}} {
		if _, err := DecodeValues(c, p, "Asset", values, true); !errors.Is(err, ErrInvalid) {
			t.Errorf("unsupported submitted role: %v", err)
		}
	}
}

func TestCollectionInputPreservesItemsAndRejectsPartialRows(t *testing.T) {
	c := testCatalog(t)
	p := access.Principal{SubjectID: NewID()}
	v := map[string]any{"name": "Ticket", "urls": []any{"https://example.com"}, "lines": []any{map[string]any{"unit": "kg", "count": int64(2)}, map[string]any{"unit": "pc", "count": int64(0)}}}
	in, err := DecodeValues(c, p, "Ticket", v, true)
	if err != nil || !reflect.DeepEqual(in.Columns["urls"], v["urls"]) || !reflect.DeepEqual(in.Columns["lines"], v["lines"]) {
		t.Fatal(in, err)
	}
	for _, item := range []any{map[string]any{"unit": "kg"}, map[string]any{"unit": "kg", "count": false}, map[string]any{"unit": "kg", "count": 1, "private": "unused"}} {
		v["lines"] = []any{item}
		if _, err := DecodeValues(c, p, "Ticket", v, true); !errors.Is(err, ErrInvalid) {
			t.Errorf("accepted incomplete tuple: %v", item)
		}
	}
}

func TestHiddenRecordValueIsUnavailableForWebAndAPI(t *testing.T) {
	c := testCatalog(t)
	raw := map[string]any{"secret": "previous"}
	if _, known, err := ReadFieldValue(c, "Ticket", "secret", raw); known || err != nil {
		t.Fatal("reconstructed hidden value", known, err)
	}
	for _, p := range []access.Principal{{SubjectID: firstID}, {SubjectID: firstID, KeyID: secondID}} {
		if ReadableField(c, p, "Ticket", "secret") {
			t.Fatal("hidden field is readable")
		}
		for _, create := range []bool{false, true} {
			if WritableField(c, p, "Ticket", "secret", create) {
				t.Fatal("hidden field is writable")
			}
			if _, err := DecodeValues(c, p, "Ticket", raw, create); !errors.Is(err, ErrForbidden) {
				t.Fatal("unexpected hidden assignment result", err)
			}
		}
	}
}

func TestCreateCannotOmitInaccessibleRequiredOrdinaryField(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"internal":{"type":"short_text","settings":{"required":true,"api":{"write":false}}}}}`)}})
	if err != nil {
		t.Fatal(err)
	}
	api := access.Principal{SubjectID: firstID, KeyID: secondID}
	_, err = DecodeValues(c, api, "Batch", map[string]any{"name": "new"}, true)
	if !errors.Is(err, ErrInvalid) || len(ValidationIssues(err)) != 0 {
		t.Fatalf("missing required value was accepted or disclosed: %v", err)
	}
	if _, err = DecodeValues(c, api, "Batch", map[string]any{"name": "old"}, false); err != nil {
		t.Fatal("unrelated PATCH", err)
	}
	if _, err = DecodeValues(c, access.Principal{SubjectID: firstID}, "Batch", map[string]any{"name": "new", "internal": "ok"}, true); err != nil {
		t.Fatal("authorized create", err)
	}
}

func TestWriteRequiresFieldReadOnSameTransport(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"internal":{"type":"short_text","settings":{"api":{"read":false,"write":true}}}}}`)}})
	if err != nil {
		t.Fatal(err)
	}
	api := access.Principal{SubjectID: firstID, KeyID: secondID}
	browser := access.Principal{SubjectID: firstID}
	for _, create := range []bool{true, false} {
		values := map[string]any{"name": "Batch", "internal": "ok"}
		if _, err := DecodeValues(c, api, "Batch", values, create); !errors.Is(err, ErrForbidden) {
			t.Fatalf("API wrote an unreadable field: %v", err)
		}
		if _, err := DecodeValues(c, browser, "Batch", values, create); err != nil {
			t.Fatal("authorized browser write", err)
		}
	}
}

func TestPreparedCommandChecksCurrentActorAndCatalog(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), fstest.MapFS{"definition/objects/Batch.json": {Data: []byte(`{"fields":{"internal":{"type":"short_text","settings":{"api":{"write":false}}}}}`)}})
	if err != nil {
		t.Fatal(err)
	}
	graph, err := NewGraph(c, "Batch", Row{ID: firstID, Version: 1})
	if err != nil {
		t.Fatal(err)
	}
	if err := graph.Root().Assign(map[string]any{"internal": "ok"}); err != nil {
		t.Fatal(err)
	}
	decoder := NewCommandDecoder(c)
	if _, err := decoder.ValidateGraph(graph, access.Principal{}); err != nil {
		t.Fatal(err)
	}
	if _, err := decoder.ValidateGraph(graph, access.Principal{KeyID: secondID}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("API actor: %v", err)
	}
	if _, err := NewCommandDecoder(valueCatalog(t)).ValidateGraph(graph, access.Principal{}); !errors.Is(err, ErrConflict) {
		t.Fatalf("different catalog: %v", err)
	}
}

func TestGraphValueOverlaysOnlyAssignedCompoundAttributes(t *testing.T) {
	g, err := NewGraph(paymentCatalog(t), "Payment", Row{ID: firstID, Version: 1, Values: map[string]any{"amountValue": "1.00", "amountCurrency": "EUR"}})
	if err != nil {
		t.Fatal(err)
	}
	if err := g.Root().Assign(map[string]any{"amountValue": "2.00"}); err != nil {
		t.Fatal(err)
	}
	v, known, err := g.Value(g.Root().Ref(), "amount")
	if err != nil || !known || !reflect.DeepEqual(v.Items(), []Item{{"value": "2.00", "currency": "EUR"}}) {
		t.Fatalf("merged currency: %v %v %v", v.Items(), known, err)
	}
}
