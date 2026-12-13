package web

import (
	"bytes"
	"encoding/json"
	"fmt"
	"testing"

	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/records"
)

func checkLivePage(t *testing.T, state *livePageState, page records.QueryPage, items []records.Row, order []string) {
	t.Helper()
	checkPageDelta(t, state.update, page, items, nil, order)
}

// Check the wire representation, including omitted properties and [] vs null.
func checkPageDelta(t *testing.T, read func(records.QueryPage) (*livePageDelta, error), page records.QueryPage, items, extend []records.Row, order []string) {
	t.Helper()
	delta, err := read(page)
	if err != nil {
		t.Fatal(err)
	}
	if items == nil {
		if delta != nil {
			t.Fatalf("unexpected page update: %+v", delta)
		}
		return
	}
	want := map[string]any{"items": items, "nextCursor": page.NextCursor}
	if extend != nil {
		want["extend"] = extend
	}
	if order != nil {
		want["order"] = order
	}
	if page.Total != nil {
		want["total"] = *page.Total
	}
	data, err := json.Marshal(delta)
	if err != nil {
		t.Fatal(err)
	}
	var got map[string]json.RawMessage
	if err := json.Unmarshal(data, &got); err != nil || len(got) != len(want) {
		t.Fatalf("got %s, expected %v: %v", data, want, err)
	}
	for key, value := range want {
		expected, err := json.Marshal(value)
		if err != nil || !bytes.Equal(got[key], expected) {
			t.Fatalf("%s: got %s, expected %s: %v", key, got[key], expected, err)
		}
	}
}

func TestLivePageProjectedRows(t *testing.T) {
	var first, second livePageState
	page := records.QueryPage{
		Items: []records.Row{
			{ID: "a", Version: 1, Values: map[string]any{"n": int64(4), "private": "visible"}, RelatedValues: map[string]any{"client.name": "One"}},
			{ID: "b", Version: 2, Values: map[string]any{"clientName": "Two"}, RelationAccess: map[string]records.RelationAccess{"client": {CanOpen: true}}},
		},
		NextCursor: "next", Total: new(int64(3)),
	}
	checkLivePage(t, &first, page, page.Items, []string{"a", "b"})
	page.Items[0].Values["n"] = json.Number("4")
	checkLivePage(t, &first, page, nil, nil)

	// Same root version, different projection. A replacement must also
	// remove values that are no longer readable.
	page.Items[0].RelatedValues["client.name"] = "One & Co"
	checkLivePage(t, &first, page, page.Items[:1], nil)
	delete(page.Items[0].Values, "private")
	checkLivePage(t, &first, page, page.Items[:1], nil)
	page.Items[1].RelationAccess["client"] = records.RelationAccess{CanOpen: false}
	checkLivePage(t, &first, page, page.Items[1:], nil)
	checkLivePage(t, &second, page, page.Items, []string{"a", "b"})
	page.Items[1].Version++
	checkLivePage(t, &first, page, page.Items[1:], nil)
	checkLivePage(t, &second, page, page.Items[1:], nil)
}

// Measure the socket's comparison and final JSON frame separately from
// PostgreSQL and the browser. The edited title belongs to a linked row.
func BenchmarkLivePageWire(b *testing.B) {
	for _, count := range []int{40, records.MaxRequestRecords} {
		page := records.QueryPage{Items: make([]records.Row, count)}
		for i := range page.Items {
			r := &page.Items[i]
			r.ID, r.Version = records.NewID(), 1
			r.Values = make(map[string]any)
			for j := range 80 {
				r.Values[fmt.Sprintf("field%d", j)] = int64(i + j)
			}
			r.RelationAccess = make(map[string]records.RelationAccess)
			for j := range 20 {
				key := fmt.Sprintf("link%d", j)
				r.Values[key+"Id"], r.Values[key+"Name"] = records.NewID(), "Partner A"
				r.RelationAccess[key] = records.RelationAccess{CanOpen: true}
			}
			r.RelatedValues = map[string]any{"link0.name": "Partner A"}
		}
		for _, mode := range []string{"initial", "rename"} {
			b.Run(fmt.Sprintf("%dx100/%s", count, mode), func(b *testing.B) {
				var state livePageState
				page.Items[0].Values["link0Name"] = "Partner A"
				page.Items[0].RelatedValues["link0.name"] = "Partner A"
				if _, err := state.update(page); err != nil {
					b.Fatal(err)
				}
				name := "Partner B"
				var size int
				b.ReportAllocs()
				for b.Loop() {
					kind, expected := "ready", count
					if mode == "initial" {
						state = livePageState{}
					} else {
						kind, expected = "update", 1
						row := &page.Items[0]
						name, row.Values["link0Name"] = row.Values["link0Name"].(string), name
						row.RelatedValues["link0.name"] = row.Values["link0Name"]
					}
					delta, err := state.update(page)
					if err != nil || delta == nil || len(delta.Items) != expected {
						b.Fatalf("expected %d rows, got %+v, %v", expected, delta, err)
					}
					frame, err := json.Marshal(liveFrame{Type: kind, Cursor: 42, Selection: 1, Presence: []records.Presence{}, Page: delta})
					if err != nil {
						b.Fatal(err)
					}
					size = len(frame)
				}
				b.ReportMetric(float64(size), "JSON-B/frame")
			})
		}
	}
}

func TestLivePageOrderAndMetadata(t *testing.T) {
	var state livePageState
	var page records.QueryPage
	checkLivePage(t, &state, page, []records.Row{}, []string{})
	checkLivePage(t, &state, page, nil, nil)
	page.Items = []records.Row{{ID: "a"}, {ID: "b"}}
	page.Total = new(int64(3))
	page.NextCursor = "next"
	checkLivePage(t, &state, page, page.Items, []string{"a", "b"})
	page.Items[0], page.Items[1] = page.Items[1], page.Items[0]
	checkLivePage(t, &state, page, []records.Row{}, []string{"b", "a"})
	page.Items = page.Items[:1]
	checkLivePage(t, &state, page, []records.Row{}, []string{"b"})
	page.Items = append(page.Items, records.Row{ID: "a"})
	checkLivePage(t, &state, page, page.Items[1:], []string{"b", "a"})
	page.NextCursor = ""
	checkLivePage(t, &state, page, []records.Row{}, nil)
	*page.Total = 2
	checkLivePage(t, &state, page, []records.Row{}, nil)
	page.Total = new(int64(2))
	checkLivePage(t, &state, page, nil, nil)
	page.Items = nil
	*page.Total = 0
	checkLivePage(t, &state, page, []records.Row{}, []string{})
	page.Total = nil
	checkLivePage(t, &state, page, []records.Row{}, nil)
	checkLivePage(t, &state, page, nil, nil)
}

func TestLivePageEncodingFailurePreservesBaseline(t *testing.T) {
	var state livePageState
	page := records.QueryPage{Items: []records.Row{{ID: "a", Version: 1}, {ID: "b", Version: 1}}}
	checkLivePage(t, &state, page, page.Items, []string{"a", "b"})
	page.Items[0].Version++
	page.Items[1].Values = map[string]any{"bad": json.RawMessage("{")}
	if delta, err := state.update(page); err == nil || delta != nil {
		t.Fatalf("expected encoding error, got %+v, %v", delta, err)
	}
	page.Items[1].Values = nil
	checkLivePage(t, &state, page, page.Items[:1], nil)
}

func TestLivePageReselectColumns(t *testing.T) {
	var state livePageState
	page := records.QueryPage{Items: []records.Row{
		{ID: "a", Version: 2, Values: map[string]any{"n": int64(4)}, RelatedValues: map[string]any{"client.name": "One"}},
		{ID: "b", Version: 1, Values: map[string]any{"n": nil}},
	}, Total: new(int64(7)), NextCursor: "next"}
	checkPageDelta(t, state.reselect, page, page.Items, nil, []string{"a", "b"})
	checkPageDelta(t, state.reselect, page, []records.Row{}, nil, nil)
	page.Items[0].Values["n"] = json.Number("4")
	page.Items[0].Values["amount"] = nil
	page.Items[0].RelatedValues["client.city"] = "Omsk"
	page.Items[1].RelatedValues = map[string]any{"client.city": nil}
	page.Items = append(page.Items, records.Row{ID: "c", Version: 3, Values: map[string]any{"amount": 10}})
	checkPageDelta(t, state.reselect, page, page.Items[2:], []records.Row{
		{ID: "a", Version: 2, Values: map[string]any{"amount": nil}, RelatedValues: map[string]any{"client.city": "Omsk"}},
		{ID: "b", Version: 1, Values: map[string]any{}, RelatedValues: map[string]any{"client.city": nil}},
	}, []string{"a", "b", "c"})
	checkLivePage(t, &state, page, nil, nil)
	delete(page.Items[0].Values, "amount")
	checkPageDelta(t, state.reselect, page, page.Items[:1], nil, nil)
	page.Items[0].Values["amount"] = 20
	checkPageDelta(t, state.reselect, page, []records.Row{}, []records.Row{{ID: "a", Version: 2, Values: map[string]any{"amount": 20}}}, nil)
	page.Items[0].Values["other"] = "added by a background update"
	checkLivePage(t, &state, page, page.Items[:1], nil)
}

func TestLivePageReselectReplacesChangedRows(t *testing.T) {
	for name, change := range map[string]func(*records.Row){
		"removed null":   func(r *records.Row) { delete(r.Values, "nullable") },
		"cleared":        func(r *records.Row) { r.Values["name"] = nil },
		"related":        func(r *records.Row) { r.RelatedValues["client.name"] = "Two" },
		"lost related":   func(r *records.Row) { r.RelatedValues = nil },
		"version":        func(r *records.Row) { r.Version++ },
		"relationAccess": func(r *records.Row) { r.RelationAccess["client"] = records.RelationAccess{CanOpen: false} },
		"avatar":         func(r *records.Row) { r.Avatar.ID = "other" },
		"cover":          func(r *records.Row) { r.Cover = nil },
		"ruleStates":     func(r *records.Row) { r.RuleStates = nil },
		"warnings":       func(r *records.Row) { r.Warnings = []records.FieldError{{Code: "changed"}} },
	} {
		t.Run(name, func(t *testing.T) {
			var state livePageState
			page := records.QueryPage{Items: []records.Row{{
				ID: "a", Version: 2, Values: map[string]any{"name": "Order", "nullable": nil},
				RelatedValues:  map[string]any{"client.name": "One"},
				RelationAccess: map[string]records.RelationAccess{"client": {CanOpen: true}},
				RuleStates:     map[string]records.RuleState{"name": {Visible: new(true)}},
				Avatar:         &fieldtypes.ImageVariant{ID: "avatar"},
				Cover:          &fieldtypes.ImageVariant{ID: "cover"},
			}}}
			checkLivePage(t, &state, page, page.Items, []string{"a"})
			change(&page.Items[0])
			page.Items[0].Values["extra"] = "new"
			if page.Items[0].RelatedValues == nil {
				page.Items[0].RelatedValues = make(map[string]any)
			}
			page.Items[0].RelatedValues["client.city"] = "Omsk"
			checkPageDelta(t, state.reselect, page, page.Items, nil, nil)
			checkLivePage(t, &state, page, nil, nil)
		})
	}
}

func TestLivePageSharesBoundedColumnNames(t *testing.T) {
	var state livePageState
	page := records.QueryPage{Items: []records.Row{
		{ID: "a", Values: map[string]any{"name": "First"}},
		{ID: "b", Values: map[string]any{"name": "Second"}},
	}}
	for i := range maxLiveColumnSets {
		key := fmt.Sprintf("key%d", i)
		page.Items = append(page.Items, records.Row{ID: key, Values: map[string]any{key: i}})
	}
	if _, err := state.update(page); err != nil {
		t.Fatal(err)
	}
	if state.rows["a"].columns == nil || state.rows["a"].columns != state.rows["b"].columns {
		t.Fatal("identical names were not shared")
	}
	last := page.Items[len(page.Items)-1:]
	if state.rows[last[0].ID].columns != nil {
		t.Fatal("retained too many column sets")
	}
	last[0].Values["more"] = "new"
	checkPageDelta(t, state.reselect, page, last, nil, nil)

	wide := records.Row{ID: "wide", Values: map[string]any{"name": "Order"}, RelatedValues: map[string]any{}}
	for i := range maxLiveColumnNames {
		wide.RelatedValues[fmt.Sprintf("client.key%d", i)] = nil
	}
	page.Items = []records.Row{wide}
	checkLivePage(t, &state, page, page.Items, []string{"wide"})
	if state.rows["wide"].columns != nil {
		t.Fatal("retained too many names")
	}
}
