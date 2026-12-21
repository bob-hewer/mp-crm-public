package app

import (
	"testing"

	"mpcrm/internal/core/records"
)

func TestSearchFieldsThroughBrowserAndPublicAPI(t *testing.T) {
	web := newRecordTestServer(t).web
	public, key := web.issueRecordKey()
	web.call("POST", web.recordsPath("Role"), graphOperatorRole(key.UserID), 201, nil)
	web.grantGraphModules()
	t.Run("search documents", func(t *testing.T) { testSearchDocuments(t, web, public) })
	t.Run("search contacts", func(t *testing.T) { testSearchContacts(t, web, public) })
}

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
	public.get(object, meeting.ID)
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

func testSearchContacts(t *testing.T, web, public recordHTTPFixture) {
	web.T, public.T = t, t
	web.idempotencyKey, public.idempotencyKey = "", ""
	type body = map[string]any
	const manager = "/api/web/admin/metadata"
	const object = "Supplier"
	fields := body{
		"phone": body{"type": "phone"}, "mail": body{"type": "email"}, "site": body{"type": "url"},
		"phones": body{"type": "multi_phone"}, "mails": body{"type": "multi_email"}, "sites": body{"type": "multi_url"},
		"office": body{"type": "contact"}, "contacts": body{"type": "multi_contact"},
		"serial": body{"type": "auto_number", "settings": body{"prefix": "REF-", "digits": 5, "start": 42, "suffix": "Z"}},
	}
	publish := func(selected ...string) {
		t.Helper()
		var catalog struct{ Revision string }
		web.call("GET", manager, nil, 200, &catalog)
		changes := body{"fields": fields, "settings": body{"searchFields": append([]string{}, selected...)}}
		web.call("POST", manager, body{"revision": catalog.Revision, "objects": body{object: changes}}, 200, nil)
	}
	publish()
	web.grantRole("graphOperator", nil, map[string][]string{object: {"read"}})
	var row records.Row
	web.call("POST", web.recordsPath(object), body{"values": body{
		"name": "Cloud supply", "phone": "+12025550129", "mail": "hello@example.test", "site": "https://shop.example.test/items",
		"phones": []string{"+12025550130", "+74951234567"}, "mails": []string{"first@example.test", "new@example.test", "new@another.test"},
		"sites":      []string{"https://first.example.test", "https://store.example.test/store"},
		"officeKind": "email", "officeValue": "office@example.test", "officeLabel": "Unlisted",
		"contacts": []body{{"kind": "url", "value": "https://vendor.example.test", "label": "Vendor"},
			{"kind": "phone", "value": "+442079460123", "label": "Unlisted"}},
	}}, 201, &row)
	check := func(term string, count int, snippet *records.SearchSnippet) {
		t.Helper()
		for _, group := range []string{"all", "records"} {
			var page records.SearchPage
			web.call("POST", "/api/web/search", body{"search": term, "group": group, "limit": 1}, 200, &page)
			if page.Totals == nil || page.Totals.Records != int64(count) || len(page.Items) != count {
				t.Fatalf("%s %q: totals %+v, items %+v", group, term, page.Totals, page.Items)
			}
			if count == 0 {
				continue
			}
			got := page.Items[0]
			if got.Row.ID != row.ID || (got.Snippet == nil) != (snippet == nil) || snippet != nil && *got.Snippet != *snippet {
				t.Fatalf("%q: row %s snippet %+v, want %+v", term, got.Row.ID, got.Snippet, snippet)
			}
		}
	}
	check("555-01-29", 0, nil)
	publish("phone", "mail", "site", "phones", "mails", "sites", "office", "contacts", "serial")
	for _, term := range []string{"+12025550129", "+1 (202) 555-01-29", "001 202 555 0129", "+1 202.555.0129"} {
		check(term, 1, &records.SearchSnippet{Match: "+12025550129"})
	}
	check("495 123–45–67", 1, &records.SearchSnippet{Before: "+7", Match: "4951234567"})
	local := body{"search": "8 (495) 123-45-67", "phone": "+74951234567", "group": "all"}
	var national records.SearchPage
	web.call("POST", "/api/web/search", local, 200, &national)
	if len(national.Items) != 1 || national.Items[0].Row.ID != row.ID || national.Items[0].Snippet == nil || national.Items[0].Snippet.Match != "+74951234567" {
		t.Fatalf("missing national phone result %+v", national)
	}
	snapshot := body{"search": local["search"], "phone": local["phone"], "group": "snapshot", "includeAvatar": false, "includeCover": false}
	var full records.SearchPage
	web.call("POST", "/api/web/search", snapshot, 200, &full)
	if len(full.Items) != 1 || full.Totals == nil || full.Totals.Records != 1 || full.Items[0].Row.ID != row.ID ||
		full.Items[0].Snippet == nil || *full.Items[0].Snippet != *national.Items[0].Snippet {
		t.Fatalf("full search lost the national phone match: %+v", full)
	}
	public.call("POST", "/api/v1/search", snapshot, 400, nil)
	delete(local, "group")
	public.call("POST", "/api/v1/search", local, 400, nil)
	web.call("POST", "/api/web/search", local, 400, nil)
	web.call("POST", web.recordsPath(object)+"/query", local, 400, nil)
	web.call("POST", "/api/web/search", body{"group": "all", "tag": "sample", "phone": "+74951234567"}, 400, nil)
	web.call("POST", "/api/web/search", body{"group": "all", "search": "8 (495) 123-45-67", "phone": "4951234567"}, 400, nil)
	web.call("POST", "/api/web/search", body{"group": "all", "search": "hello", "phone": "+74951234567"}, 400, nil)
	check("20 7946 0123", 1, &records.SearchSnippet{Before: "+44", Match: "2079460123"})
	check("HELLO@", 1, &records.SearchSnippet{Match: "hello@", After: "example.test"})
	check("NEW@", 1, &records.SearchSnippet{Match: "new@", After: "example.test"})
	check("office@", 1, &records.SearchSnippet{Match: "office@", After: "example.test"})
	check("SHOP.Example", 1, &records.SearchSnippet{Before: "https://", Match: "shop.example", After: ".test/items"})
	check("Store", 1, &records.SearchSnippet{Before: "https://", Match: "store", After: ".example.test/store"})
	check("ref-00042z", 1, &records.SearchSnippet{Match: "REF-00042Z"})
	// Other objects can legitimately have titles such as "Phone". Scope
	// these negatives to the object whose stored contact JSON is under test.
	for _, term := range []string{"Unlisted", "phone", "label", "first@example.testnew", "ref00042", "tel5550129"} {
		var result records.SearchPage
		web.call("POST", "/api/web/search", body{"group": "records", "object": object, "search": term}, 200, &result)
		if result.Totals == nil || result.Totals.Records != 0 || len(result.Items) != 0 {
			t.Fatalf("unexpected supplier match %q: %+v", term, result)
		}
	}
	public.get(object, row.ID)
	var page records.SearchPage
	public.call("POST", "/api/v1/search", body{"search": "REF-00042Z"}, 200, &page)
	if len(page.Items) != 0 {
		t.Fatal("selected fields escaped browser search", page)
	}
	web.call("PATCH", web.recordsPath(object)+"/"+row.ID, body{"version": row.Version, "values": body{
		"phone": nil, "phones": []string{"+12025550130"}, "contacts": []body{},
	}}, 200, nil)
	check("555-01-29", 0, nil)
	check("495 123–45–67", 0, nil)
	check("20 7946 0123", 0, nil)
	publish()
	check("ref-00042z", 0, nil)
	check("new@", 0, nil)
	check("Cloud supply", 1, nil)
}
