package app

import (
	"testing"

	"mpcrm/internal/core/records"
)

func testSearchDocuments(t *testing.T, web, public recordHTTPFixture) {
	web.T, public.T = t, t
	web.idempotencyKey, public.idempotencyKey = "", ""
	type body = map[string]any
	const manager = "/api/web/admin/metadata"
	const object = "Meeting"
	publish := func(fields ...string) {
		t.Helper()
		var catalog struct{ Revision string }
		web.call("GET", manager, nil, 200, &catalog)
		changes := body{"fields": body{"description": body{"type": "rich_text"}, "notes": body{"type": "rich_text"}},
			"settings": body{"searchFields": append([]string{}, fields...)}}
		web.call("POST", manager, body{"revision": catalog.Revision, "objects": body{object: changes}}, 200, nil)
	}
	publish()
	web.grantRole("graphOperator", nil, map[string][]string{object: {"read"}})
	doc := func(nodes ...body) body {
		return body{"schemaVersion": 1, "doc": body{"type": "doc", "content": []body{{"type": "paragraph", "content": nodes}}}}
	}
	note := doc(body{"type": "text", "text": "Othernote"})
	id := records.NewID()
	description := doc(body{"type": "text", "text": "Before Due"},
		body{"type": "text", "text": "diligence", "marks": []body{{"type": "link", "attrs": body{"href": "https://hiddentarget.example"}}}},
		body{"type": "text", "text": " for "}, body{"type": "mention", "attrs": body{"id": id, "label": "Seller"}})
	var meeting records.Row
	web.call("POST", web.recordsPath(object), body{"values": body{"name": "Meeting title", "description": description, "notes": note}}, 201, &meeting)
	search := func(term string, expected *records.SearchSnippet) {
		t.Helper()
		for _, group := range []string{"all", "records"} {
			var page records.SearchPage
			web.call("POST", "/api/web/search", body{"search": term, "group": group, "limit": 1}, 200, &page)
			if expected == nil {
				if len(page.Items) != 0 || page.Totals == nil || *page.Totals != (records.SearchTotals{}) {
					t.Fatalf("unexpected hit for %s: %+v", term, page)
				}
			} else if len(page.Items) != 1 || page.Totals == nil || page.Totals.Records != 1 || page.Items[0].Row.ID != meeting.ID ||
				page.Items[0].Snippet == nil || *page.Items[0].Snippet != *expected || page.Items[0].Row.Values["description"] != nil {
				t.Fatalf("unexpected result for %s: %+v", term, page)
			}
		}
	}
	search("duediligence", nil)
	publish("description")
	search("duediligence", &records.SearchSnippet{Before: "Before ", Match: "Duediligence", After: " for @Seller"})
	for _, hidden := range []string{id, "hiddentarget", "paragraph", "Othernote"} {
		search(hidden, nil)
	}
	var page records.SearchPage
	public.call("POST", "/api/v1/search", body{"search": "duediligence"}, 200, &page)
	if len(page.Items) != 0 {
		t.Fatal("content escaped browser search", page)
	}
	web.call("PATCH", web.recordsPath(object)+"/"+meeting.ID, body{"version": meeting.Version, "values": body{"description": doc(body{"type": "text", "text": "Revisedagenda"})}}, 200, &meeting)
	search("duediligence", nil)
	search("Revisedagenda", &records.SearchSnippet{Match: "Revisedagenda"})
	publish("notes")
	search("Revisedagenda", nil)
	search("othernote", &records.SearchSnippet{Match: "Othernote"})
	web.call("PATCH", web.recordsPath(object)+"/"+meeting.ID, body{"version": meeting.Version, "values": body{"notes": nil}}, 200, nil)
	search("othernote", nil)
	publish()
}
