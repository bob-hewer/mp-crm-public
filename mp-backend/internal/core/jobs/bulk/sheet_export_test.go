package bulk

import (
	"testing"

	"mpcrm/internal/core/records"
)

func TestSheetExportOptionsRequireUnambiguousScope(t *testing.T) {
	const valid = `{"object":"Invoice","format":"csv","columns":[{"field":"name","header":"Номер"}]`
	q, err := ParseSheetExport([]byte(valid + `,"query":{"search":"Книги"}}`))
	if err != nil || q.BatchSize != records.DefaultPageSize || q.Query.Search != "Книги" {
		t.Fatal(q, err)
	}
	for _, suffix := range []string{
		`,"ids":[]}`, `,"ids":["x"]}`, `,"columns":[]}`,
		`,"token":"be68d110-8837-48f0-acdc-cc1754310f1b","query":{}}`,
		`,"batchSize":0}`, `,"query":{"countOnly":true}}`, `,"query":{"fields":["id"]}}`,
		`,"format":"zip"}`, `,"subject":"x"}`,
	} {
		if _, err := ParseSheetExport([]byte(valid + suffix)); err == nil {
			t.Errorf("accepted %s", suffix)
		}
	}
}

func TestSheetExportProjectsOnlyAuthorizedLabels(t *testing.T) {
	attrs := []records.AttributeDescription{{Key: "customerId", Role: "id"}, {Key: "customerName", Role: "name"}}
	single := records.FieldDescription{Relation: "one", Attributes: attrs}
	multiple := records.FieldDescription{Relation: "many", Multiple: true, Attributes: attrs}
	row := records.Row{Values: map[string]any{
		"customerId": "private", "customerName": "Покупатель",
		"buyers": []any{map[string]any{"name": "Иван", "canOpen": false, "avatar": "private"}, map[string]any{"name": "Ольга", "id": "private", "canOpen": true}, map[string]any{"id": "private"}},
	}}
	val, err := sheetCell(row, "customer", single)
	if err != nil || val != "Покупатель" {
		t.Fatal(val, err)
	}
	names, err := sheetCell(row, "buyers", multiple)
	if err != nil || names != `["Иван","Ольга"]` {
		t.Fatal(names, err)
	}
	delete(row.Values, "customerName")
	val, err = sheetCell(row, "customer", single)
	if err != nil || val != "" {
		t.Fatal(val, err)
	}
}
