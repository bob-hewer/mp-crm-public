package postgres

import (
	"errors"
	"mpcrm/internal/core/presentation"
	"mpcrm/internal/core/records"
	"strings"
	"testing"
)

const requiredColumns = `{
  "fields":{
    "status":{"type":"enum","settings":{"options":["new","paid"]}},
    "balance":{"type":"integer"},
    "amount":{"type":"integer"}
  },
  "settings":{"kanbanColumns":[
    {"field":"status","key":"new","exitRequired":["amount","balance"]},
    {"field":"status","key":"paid","required":["balance"]}
  ]}
}`

func TestKanbanEntryRequired(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, pipelineFiles(requiredColumns))
	values := map[string]any{"name": "Payment", "status": "paid"}
	_, err := r.Create(ctx, p, "Deal", records.Change{Values: values})
	if issues := records.ValidationIssues(err); len(issues) != 1 || issues[0].Field != "balance" || issues[0].Code != "required" {
		t.Fatal("creation", issues, err)
	}
	values["balance"] = 0
	row := fCreate(t, r, p, "Deal", values)
	if _, err = r.Update(ctx, p, "Deal", row.ID, records.Change{Version: 1, Values: map[string]any{"balance": nil, "status": "paid"}}); err != nil {
		t.Fatal("same column", err)
	}
	if _, err = r.Update(ctx, p, "Deal", row.ID, records.Change{Version: 2, Values: map[string]any{"status": "new"}}); err != nil {
		t.Fatal(err)
	}
	_, err = r.Update(ctx, p, "Deal", row.ID, records.Change{Version: 3, Values: map[string]any{"status": "paid"}})
	if issues := records.ValidationIssues(err); len(issues) != 1 || issues[0].Field != "balance" {
		t.Fatal("return must enforce entry only by default", issues, err)
	}
}

func TestKanbanRequiredMove(t *testing.T) {
	ctx := t.Context()
	spec := strings.Replace(requiredColumns, `"fields":{`, `"fields":{"note":{"type":"short_text","settings":{"rules":{"required":[{"field":"status","op":"eq","value":"paid"}]}}},`, 1)
	base, pool, p := recordFixture(t, pipelineFiles(spec))
	db := &Service{sessionPool: pool}
	db.ConfigureKanban(records.KanbanCapabilities{EntryRequired: true, ExitRequired: true})
	r := db.Records(base.snapshot)
	type values = map[string]any
	row := fCreate(t, r, p, "Deal", values{"name": "Payment", "status": "new", "amount": 0})
	move := presentation.BoardMove{Target: presentation.Target{Object: "Deal", ID: row.ID, Version: 1}, GroupBy: "status", Value: "paid", Position: &presentation.BoardPosition{BoardVersion: 1}}
	reject := func(err error) {
		t.Helper()
		issues := records.ValidationIssues(err)
		if len(issues) != 2 || issues[0].Field != "note" || issues[1].Field != "balance" || issues[0].Code != "required" || issues[1].Code != "required" {
			t.Fatal("expected independent and combined column requirements", issues, err)
		}
	}
	_, err := r.ValidateEdits(ctx, p, records.Node{Object: "Deal", ID: row.ID, Version: 1, Values: values{"status": "paid"}}, nil, nil)
	reject(err)
	_, err = r.MoveBoard(ctx, p, move)
	reject(err)
	move.Values = values{"balance": 0, "note": "Paid"}
	move.Position.Before = fCreate(t, r, p, "Deal", values{"name": "Other", "status": "new"}).ID
	if _, err := r.MoveBoard(ctx, p, move); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal("bad anchor", err)
	}
	unchanged, err := r.Get(ctx, p, "Deal", row.ID)
	if err != nil || unchanged.Values["balance"] != nil || unchanged.Values["note"] != nil || unchanged.Values["status"] != "new" || unchanged.Version != 1 {
		t.Fatal(unchanged, err)
	}
	move.Position.Before = ""
	result, err := r.MoveBoard(ctx, p, move)
	if err != nil || result.Values["note"] != "Paid" || result.Values["balance"] == nil || result.Values["status"] != "paid" || result.Version != 2 {
		t.Fatal(result, err)
	}
}
