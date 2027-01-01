package postgres

import (
	"errors"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/document"
	"mpcrm/internal/core/records"
	"mpcrm/internal/utils/jsonutil"
)

func TestDocumentRecordsAndSchema(t *testing.T) {
	ctx := t.Context()
	repo, pool, p := recordFixture(t, fstest.MapFS{"definition/objects/Article.json": {Data: []byte(`{"fields":{"body":{"type":"rich_text","settings":{"required":true}}}}`)}})
	schema, err := repo.RecordSchema(ctx, p, "Article")
	if err != nil {
		t.Fatal(err)
	}
	bounds := schema.Fields["body"].Document
	if bounds == nil || bounds.SchemaVersion != document.Version || bounds.MaxBytes != document.MaxBytes {
		t.Fatal(bounds)
	}
	data, err := jsonutil.ParseObject([]byte(`{"schemaVersion":1,"doc":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Hello!"}]}]}}`))
	if err != nil {
		t.Fatal(err)
	}
	created := fCreate(t, repo, p, "Article", map[string]any{"name": "Example", "body": data})
	for _, bad := range []any{data["doc"], "plain", map[string]any{"schemaVersion": 1, "doc": map[string]any{"type": "doc", "content": []any{map[string]any{"type": "paragraph"}}}}} {
		_, err := repo.Update(ctx, p, "Article", created.ID, records.Change{Version: created.Version, Values: map[string]any{"body": bad}})
		if !errors.Is(err, records.ErrInvalid) {
			t.Error(bad, err)
		}
	}
	row, err := repo.Get(ctx, p, "Article", created.ID)
	value, decodeErr := document.Parse(row.Values["body"])
	if err != nil || decodeErr != nil || value.Text() != "Hello!" || row.Version != created.Version {
		t.Fatal(row, err, decodeErr)
	}
	// A pre-upgrade value must survive without being presented as valid Tiptap.
	if _, err := pool.Exec(ctx, "UPDATE "+objectTable("Article")+" SET "+attr("body")+"='{\"type\":\"doc\"}'::jsonb WHERE id=$1", row.ID); err != nil {
		t.Fatal(err)
	}
	row, err = repo.Get(ctx, p, "Article", created.ID)
	if _, exists := row.Values["body"]; err != nil || exists || row.Values["name"] != "Example" || len(row.Warnings) != 1 || row.Warnings[0].Code != "invalid_document" {
		t.Fatal(row, err)
	}
}

func TestDocumentConditionalRequired(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Article.json": {Data: []byte(`{"fields":{
	  "published":{"type":"boolean"},
	  "body":{"type":"rich_text","settings":{"rules":{"required":[{"field":"published","op":"eq","value":true}]}}}
	}}`)}})
	body := func(content string) map[string]any {
		t.Helper()
		value, err := jsonutil.ParseObject([]byte(`{"schemaVersion":1,"doc":{"type":"doc","content":[{"type":"paragraph"` + content + `}]}}`))
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	for _, paragraph := range []string{"", `,"content":[{"type":"text","text":"  "}]`} {
		record := fCreate(t, repo, p, "Article", map[string]any{"name": "Draft", "published": false, "body": body(paragraph)})
		_, err := repo.Update(ctx, p, "Article", record.ID, records.Change{Version: record.Version, Values: map[string]any{"published": true}})
		expectDynamicIssue(t, err, "body", "required")
		got, err := repo.Get(ctx, p, "Article", record.ID)
		if err != nil || got.Version != record.Version || got.Values["published"] != false {
			t.Fatal("invalid transition persisted", got, err)
		}
	}
	for _, text := range []string{`{"type":"text","text":"Ready"}`, `{"type":"mention","attrs":{"id":"ffffffff-ffff-4fff-8fff-ffffffffffff","label":"User"}}`} {
		fCreate(t, repo, p, "Article", map[string]any{"name": "Public", "published": true, "body": body(`,"content":[` + text + `]`)})
	}
}

// P1: stale editors cannot overwrite structured history.
func TestDocumentHistory(t *testing.T) {
	ctx := t.Context()
	repo, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Article.json": {Data: []byte(`{"fields":{"body":{"type":"rich_text"}}}`)}})
	doc := func(text string) map[string]any {
		d, e := jsonutil.ParseObject([]byte(`{"schemaVersion":1,"doc":{"type":"doc","content":[{"type":"columns","content":[{"type":"column","content":[{"type":"codeBlock","attrs":{"language":"go"},"content":[{"type":"text","text":"` + text + `"}]}]},{"type":"column","content":[{"type":"youtube","attrs":{"videoId":"abcdefghijk"}}]}]}]}}`))
		if e != nil {
			t.Fatal(e)
		}
		return d
	}
	a := fCreate(t, repo, p, "Article", map[string]any{"name": "History", "body": doc("before")})
	update := func(text string) error {
		_, err := repo.Update(ctx, p, "Article", a.ID, records.Change{Version: a.Version, Values: map[string]any{"body": doc(text)}})
		return err
	}
	if err := update("after"); err != nil {
		t.Fatal(err)
	}
	if err := update("stale"); !errors.Is(err, records.ErrConflict) {
		t.Fatal(err)
	}
	history, err := repo.History(ctx, p, records.Ref{Object: "Article", ID: a.ID}, records.HistoryQuery{})
	if err != nil || len(history.Items) != 2 {
		t.Fatal(history, err)
	}
	for text, value := range map[string]any{"before": history.Items[0].Before["body"], "after": history.Items[0].After["body"]} {
		got, err := document.Parse(value)
		if err != nil || got.Preview() != text || got.Doc.Content[0].Content[1].Content[0].Attrs["videoId"] != "abcdefghijk" {
			t.Fatal(value, err)
		}
	}
}
