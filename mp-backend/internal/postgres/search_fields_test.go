package postgres

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/records"
	"mpcrm/resources"
)

func TestGlobalSearchPagesByTitleThenContent(t *testing.T) {
	ctx := t.Context()
	const path = "definition/objects/Entry.json"
	definition := func(fields string) *fstest.MapFile {
		return &fstest.MapFile{Data: []byte(fmt.Sprintf(`{"settings":{"searchFields":%s},"fields":{"code":{"type":"short_text"},"memo":{"type":"long_text"}}}`, fields))}
	}
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{path: definition("[]")})
	publish := func(fields string) {
		t.Helper()
		repo.files[path] = definition(fields)
		next, err := metadata.Load(resources.Factory(), repo.files)
		if err != nil {
			t.Fatal(err)
		}
		if err := repo.service.PublishObjectDefinitions(ctx, next, repo.catalog.Digest(), admin); err != nil {
			t.Fatal(err)
		}
		repo.catalog = next
		repo.service.PrepareRecordModel(next)
	}
	for range 201 {
		fCreate(t, repo, admin, "Entry", map[string]any{"name": "Ordinary", "code": "XX ЗАЯВКА 17", "memo": "заявка"})
	}
	title := fCreate(t, repo, admin, "Entry", map[string]any{"name": "Заявка", "memo": "заявка"})
	task := fCreate(t, repo, admin, "Task", map[string]any{"name": "Заявка"})
	page := func(offset int, total int64, count int) []records.SearchItem {
		t.Helper()
		p, err := repo.Search(ctx, admin, records.Search{Search: "заявка", Offset: offset, Group: "all", Limit: 3})
		if err != nil || p.Totals == nil || p.Totals.Tasks != 1 || p.Totals.Records != total || len(p.Items) != count {
			t.Fatalf("offset %d: %+v, %+v, %v", offset, p.Totals, p.Items, err)
		}
		return p.Items
	}
	page(0, 1, 2)
	publish(`["code","memo"]`)
	rows := page(0, 202, 3)
	if rows[0].Row.ID != title.ID || rows[1].Row.ID != task.ID || rows[2].Object != "Entry" || len(rows[2].Row.Values) != 1 {
		t.Fatalf("expected both title hits before one content result: %+v", rows)
	}
	want := records.SearchSnippet{Before: "XX ", Match: "ЗАЯВКА", After: " 17"}
	if rows[0].Snippet != nil || rows[1].Snippet != nil || rows[2].Snippet == nil || *rows[2].Snippet != want {
		t.Fatalf("unexpected match details: %+v", rows)
	}
	if page(202, 202, 1)[0].Row.ID == rows[2].Row.ID {
		t.Fatal("repeated the first content match on the final page")
	}
	var matches []records.SearchItem
	snapshot := records.Search{Group: "snapshot", Search: "заявка", IncludeAvatar: new(bool)}
	err := repo.SearchSnapshot(ctx, admin, snapshot, func(hit records.SearchItem) error {
		matches = append(matches, hit)
		if len(matches) == 1 {
			// A write between the title and content passes belongs to the next search.
			fCreate(t, repo, admin, "Entry", map[string]any{"name": "Inserted", "memo": "заявка"})
		}
		return nil
	})
	if err != nil || len(matches) != 203 || matches[0].Row.ID != title.ID || matches[1].Row.ID != task.ID {
		t.Fatalf("inconsistent full search: %d hits, %v", len(matches), err)
	}
	for i, hit := range matches {
		if hit.Row.Values["updatedAt"] == nil || i >= 2 && (hit.Snippet == nil || *hit.Snippet != want) ||
			i > 2 && hit.Row.ID <= matches[i-1].Row.ID {
			t.Fatalf("unexpected snapshot hit at %d: %+v", i, hit)
		}
	}
	context := strings.Repeat("💡", 49)
	fCreate(t, repo, admin, "Entry", map[string]any{"name": "Ordinary", "memo": context + "Скидка 20%" + context})
	p, err := repo.Search(ctx, admin, records.Search{Search: "скидка 20%", Group: "records"})
	want = records.SearchSnippet{Before: "…" + strings.Repeat("💡", 48), Match: "Скидка 20%", After: strings.Repeat("💡", 48) + "…"}
	if err != nil || len(p.Items) != 1 || p.Items[0].Snippet == nil || *p.Items[0].Snippet != want {
		t.Fatalf("context must be bounded at character boundaries: %+v %v", p, err)
	}
	publish("[]")
	page(0, 1, 2)
}

func TestGlobalSearchRechecksRowAndAttributeGrants(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Note.json": {Data: []byte(`{"settings":{"searchFields":["description","memo"]},
			"fields":{"owner":{"type":"relation"},"description":{"type":"rich_text"},"memo":{"type":"short_text"}},
			"relations":{"owner":{"targets":["User"]}}}`)},
	})
	type values = map[string]any
	member := discussionMember(t, repo, admin, "reader@example.com")
	role := fCreate(t, repo, admin, "Role", values{"key": "bookkeeper", "name": "Bookkeeper", "users": []any{values{"id": member.SubjectID}}})
	publish := func(field, attribute metadata.AccessLevel) {
		t.Helper()
		err := repo.publishACL(ctx, admin, "Note", records.ObjectACL{OwnerField: "owner", Grants: []records.RoleGrant{{
			RoleID: role.ID, Action: "read", Scope: "all", FieldAccess: map[string]metadata.AccessLevel{"description": field, "name": metadata.AccessOwn},
			AttributeAccess: map[string]metadata.AccessLevel{"description": attribute},
		}}})
		if err != nil {
			t.Fatal(err)
		}
	}
	document := values{"schemaVersion": 1, "doc": values{"type": "doc", "content": []any{values{"type": "paragraph", "content": []any{values{"type": "text", "text": "Private needle"}}}}}}
	mine := fCreate(t, repo, admin, "Note", values{"ownerId": member.SubjectID, "name": "Accessible", "description": document})
	other := fCreate(t, repo, admin, "Note", values{"ownerId": admin.SubjectID, "name": "Restricted needle", "description": document, "memo": "Other needle"})
	check := func(expected int) {
		t.Helper()
		for _, group := range []string{"all", "records"} {
			page, err := repo.Search(ctx, member, records.Search{Group: group, Search: "needle"})
			if err != nil || page.Totals == nil || page.Totals.Records != int64(expected) || len(page.Items) != expected {
				t.Fatalf("%s: unexpected matches %+v %v", group, page, err)
			}
			for _, item := range page.Items {
				switch item.Row.ID {
				case mine.ID:
					if item.Snippet == nil || item.Snippet.Before != "Private " || expected != 2 {
						t.Fatalf("missing own match: %+v", item)
					}
				case other.ID:
					if item.Row.Values["name"] != nil || item.Snippet == nil || item.Snippet.Before != "Other " {
						t.Fatalf("inaccessible title or snippet affected ranking: %+v", item)
					}
				default:
					t.Fatal("unrelated match", item)
				}
			}
		}
	}
	publish(metadata.AccessAll, metadata.AccessOwn)
	check(2)
	publish(metadata.AccessOwn, metadata.AccessNone)
	check(1)
	publish(metadata.AccessNone, metadata.AccessNone)
	check(1)
	if _, err := repo.Update(ctx, admin, "Role", role.ID, records.Change{Version: role.Version, Values: values{"users": []any{}}}); err != nil {
		t.Fatal(err)
	}
	check(0)
	page, err := repo.Search(ctx, admin, records.Search{Search: "needle", Group: "all"})
	if err != nil || len(page.Items) != 2 || page.Items[0].Row.ID != other.ID || page.Items[0].Snippet != nil {
		t.Fatalf("administrator lost the visible title: %+v %v", page, err)
	}
}

func TestSearchDocumentsUpgradeAndRestore(t *testing.T) {
	ctx := t.Context()
	const path = "definition/objects/Article.json"
	definition := func(field string) *fstest.MapFile {
		return &fstest.MapFile{Data: []byte(fmt.Sprintf(`{"settings":{"searchFields":[%q]},"fields":{"body":{"type":"rich_text"},"note":{"type":"rich_text"}}}`, field))}
	}
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{path: definition("body")})
	type values = map[string]any
	body := func(text string) values {
		return values{"schemaVersion": 1, "doc": values{"type": "doc", "content": []any{values{"type": "paragraph", "content": []any{values{"type": "text", "text": text}}}}}}
	}
	var row records.Row
	for range 20 {
		row = fCreate(t, repo, admin, "Article", values{"name": "Article", "body": body("Published text"), "note": body("Replacement")})
	}
	search := func(text string, total int64) {
		t.Helper()
		page, err := repo.Search(ctx, admin, records.Search{Search: text, Group: "records", Limit: 1})
		if err != nil || page.Totals == nil || page.Totals.Records != total || len(page.Items) != min(1, int(total)) {
			t.Fatalf("expected %d current documents: %+v, %v", total, page.Totals, err)
		}
	}
	search("Published text", 20)
	// A table cell in a column contributes its visible text. Neither node
	// names nor the destination of an embedded link are indexed.
	block := func(kind string, children ...any) values { return values{"type": kind, "content": children} }
	cell := block("tableCell", block("paragraph", values{"type": "text", "text": "Nested phrase"}))
	columns := block("columns", block("column", block("table", block("tableRow", cell))), block("column", values{"type": "media", "attrs": values{"kind": "audio", "src": "https://hidden.example.test/secret.wav"}}))
	fCreate(t, repo, admin, "Article", values{"name": "Another article", "body": values{"schemaVersion": 1, "doc": block("doc", columns)}})
	search("Nested phrase", 1)
	search("hidden.example.test", 0)
	search("tableCell", 0)
	if err := repo.Archive(ctx, admin, "Article", row.ID, row.Version); err != nil {
		t.Fatal(err)
	}
	search("Published text", 19)
	// Simulate the prior installation on this disposable database only.
	if _, err := pool.Exec(ctx, "DROP TABLE "+searchDocuments+"; ALTER TABLE "+accountRegistration+" DROP COLUMN record_search_store"); err != nil {
		t.Fatal(err)
	}
	if err := repo.service.VerifyCatalog(ctx, repo.catalog); !errors.Is(err, publication.ErrMigrationRequired) {
		t.Fatal(err)
	}
	for range 2 {
		if err := repo.service.PublishCatalog(ctx, repo.catalog, false); err != nil {
			t.Fatal(err)
		}
		if err := repo.service.VerifyCatalog(ctx, repo.catalog); err != nil {
			t.Fatal(err)
		}
		search("Published text", 19)
	}
	restored, err := repo.Restore(ctx, admin, "Article", row.ID, row.Version+1)
	if err != nil {
		t.Fatal(err)
	}
	search("Published text", 20)
	// A failed preparation must retain both the selected field and its old text.
	if _, err := pool.Exec(ctx, "ALTER TABLE "+searchDocuments+" ADD CONSTRAINT reject_note CHECK (field_key <> 'note')"); err != nil {
		t.Fatal(err)
	}
	repo.files[path] = definition("note")
	next, err := metadata.Load(resources.Factory(), repo.files)
	if err != nil {
		t.Fatal(err)
	}
	if err := repo.service.PublishObjectDefinitions(ctx, next, repo.catalog.Digest(), admin); err == nil {
		t.Fatal("published metadata with incomplete search text")
	}
	if err := repo.service.VerifyCatalog(ctx, repo.catalog); err != nil {
		t.Fatal(err)
	}
	search("Replacement", 0)
	search("Published text", 20)
	// A storage error during the final write must roll back the record too.
	if _, err := pool.Exec(ctx, "ALTER TABLE "+searchDocuments+" ADD CONSTRAINT reject_edit CHECK (content <> 'Rejected')"); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.Update(ctx, admin, "Article", row.ID, records.Change{Version: restored.Version, Values: values{"body": body("Rejected")}}); err == nil {
		t.Fatal("updated the row without its search text")
	}
	if current, err := repo.Get(ctx, admin, "Article", row.ID); err != nil || current.Version != restored.Version {
		t.Fatal(current, err)
	}
	search("Rejected", 0)
	search("Published text", 20)
	if _, err := pool.Exec(ctx, "ALTER TABLE "+searchDocuments+" RENAME TO previous_search_documents; CREATE TABLE "+searchDocuments+" (LIKE mpcrm_records.previous_search_documents INCLUDING ALL)"); err != nil {
		t.Fatal(err)
	}
	if err := repo.service.VerifyCatalog(ctx, repo.catalog); err == nil || errors.Is(err, publication.ErrMigrationRequired) {
		t.Fatal("accepted a replaced search store", err)
	}
}

func TestGlobalSearchPhoneTitleAndContactGrants(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Directory.json": {Data: []byte(`{"settings":{"titleField":"phone","searchFields":["office","contacts"]},
			"fields":{"phone":{"type":"phone"},"office":{"type":"contact"},"contacts":{"type":"multi_contact"},"owner":{"type":"relation"}},
			"relations":{"owner":{"targets":["User"]}}}`)},
	})
	type values = map[string]any
	member := discussionMember(t, repo, admin, "reader@example.com")
	role := fCreate(t, repo, admin, "Role", values{"key": "reader", "name": "Reader", "users": []any{values{"id": member.SubjectID}}})
	const number = "+12025550129"
	add := func(owner, title string) string {
		t.Helper()
		return fCreate(t, repo, admin, "Directory", values{
			"name": "Listing", "ownerId": owner, "phone": title, "officeKind": "email", "officeValue": "office@example.test", "officeLabel": "Number " + number,
			"contacts": []any{values{"kind": "phone", "value": "+12025550131", "label": "First"}, values{"kind": "phone", "value": number, "label": "Second"}},
		}).ID
	}
	title := add(admin.SubjectID, number)
	own := add(member.SubjectID, "+12025550130")
	other := add(admin.SubjectID, "+12025550132")
	check := func(level metadata.AccessLevel, matches ...string) {
		t.Helper()
		err := repo.publishACL(ctx, admin, "Directory", records.ObjectACL{OwnerField: "owner", Grants: []records.RoleGrant{{
			RoleID: role.ID, Action: "read", Scope: "all", AttributeAccess: map[string]metadata.AccessLevel{
				"officeValue": metadata.AccessNone, "contactsValue": level, "contactsLabel": metadata.AccessNone, "contactsKind": metadata.AccessNone,
			},
		}}})
		if err != nil {
			t.Fatal(err)
		}
		for _, term := range []string{"202 555-0129", number} {
			page, err := repo.Search(ctx, member, records.Search{Search: term, Group: "records"})
			if err != nil || page.Totals == nil || page.Totals.Records != int64(len(matches)+1) || len(page.Items) != len(matches)+1 {
				t.Fatalf("%s: unexpected search results %+v %v", level, page, err)
			}
			if page.Items[0].Row.ID != title || page.Items[0].Snippet != nil {
				t.Fatalf("%s: expected one title first, got %+v", level, page.Items)
			}
			seen := map[string]bool{}
			for _, hit := range page.Items[1:] {
				id := hit.Row.ID
				s := hit.Snippet
				if !slices.Contains(matches, id) || seen[id] || s == nil || s.Before+s.Match+s.After != number {
					t.Fatalf("%s: unauthorized or repeated contact %s %+v", level, id, s)
				}
				seen[id] = true
			}
		}
		for _, term := range []string{"office@example", "Second", "Number +1", "phone"} {
			got, err := repo.Search(ctx, member, records.Search{Search: term, Group: "all"})
			if err != nil || len(got.Items) != 0 || got.Totals == nil || got.Totals.Records != 0 {
				t.Fatalf("matched hidden contact attribute %q: %+v %v", term, got, err)
			}
		}
	}
	check(metadata.AccessAll, own, other)
	check(metadata.AccessOwn, own)
	check(metadata.AccessNone)
}
