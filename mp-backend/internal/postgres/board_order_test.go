package postgres

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/presentation"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
)

func TestPresentationBoardPositions(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, fstest.MapFS{"definition/objects/Deal.json": {Data: []byte(`{
		"fields":{"phase":{"type":"enum","settings":{"options":["a","b"]}},
			"tier":{"type":"enum","settings":{"options":["first","second"]}},"flag":{"type":"boolean"}}}`)}})
	var rows []records.Row
	for _, name := range []string{"First", "Second", "Third", "Fourth", "Other"} {
		stage := "a"
		if name == "Other" {
			stage = "b"
		}
		row, err := r.Create(ctx, p, "Deal", records.Change{Values: map[string]any{"phase": stage, "name": name}})
		if err != nil {
			t.Fatal(err)
		}
		rows = append(rows, row)
	}
	var selected presentation.Board
	if err := json.Unmarshal([]byte(`{"object":"Deal","groupBy":"phase","manual":true,"columns":[{"value":"a"}],"query":{"fields":["name"],"limit":2}}`), &selected); err != nil {
		t.Fatal(err)
	}
	read := func(b presentation.Board, rev int64, want ...string) records.QueryPage {
		t.Helper()
		result, err := r.Kanban(ctx, p, b)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(result)
		var version struct{ BoardVersion int64 }
		if err = json.Unmarshal(raw, &version); err != nil || version.BoardVersion != rev {
			t.Fatal("board revision", string(raw), rev, err)
		}
		col := result.Columns[0]
		if len(col.Items) != len(want) {
			t.Fatal(col, want)
		}
		for i, name := range want {
			if col.Items[i].Values["name"] != name {
				t.Fatal(col.Items, want)
			}
		}
		return col
	}
	if err := r.run(ctx, p, func(tx *recordTx) error {
		var plan transfer.Presentation
		for i, row := range rows[:4] {
			plan.BoardPositions = append(plan.BoardPositions, transfer.BoardPosition{
				Object: "Deal", Field: "phase", Column: "v:a", Record: row.ID, Rank: int64(i+1) * 100,
			})
		}
		return tx.restorePresentation(plan)
	}); err != nil {
		t.Fatal(err)
	}
	first := read(selected, 1, "First", "Second")
	if first.NextCursor == "" || *first.Total != 4 {
		t.Fatal(first)
	}
	raw, err := base64.RawURLEncoding.DecodeString(first.NextCursor)
	var cursor queryCursor
	if err != nil || json.Unmarshal(raw, &cursor) != nil || cursor.ID != rows[1].ID || len(cursor.Values) != 0 {
		t.Fatal("board cursors must contain no internal ranks", cursor, err)
	}
	// Dropping after the visible end of page one must leave page two after it.
	body := `{"object":"Deal","groupBy":"phase","id":"` + rows[4].ID + `","version":1,"value":"a","position":{"boardVersion":1,"after":"` + rows[1].ID + `"}}`
	for range 2 {
		updated := viewMove(t, r, p, "kanban", body, "cross", nil)
		if updated.Version != 2 || updated.Values["phase"] != "a" {
			t.Fatal(updated)
		}
	}
	selected.Columns[0].Cursor = first.NextCursor
	if _, err := r.Kanban(ctx, p, selected); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("accepted old board cursor", err)
	}
	selected.Columns[0].Cursor = ""
	first = read(selected, 2, "First", "Second")
	selected.Columns[0].Cursor = first.NextCursor
	read(selected, 2, "Other", "Third")
	selected.Columns[0].Cursor = ""
	selected.Query.Limit = 20
	move := func(version string) string {
		return `{"object":"Deal","groupBy":"phase","id":"` + rows[3].ID + `","version":1,"value":"a","position":{"boardVersion":` + version + `,"before":"` + rows[0].ID + `"}}`
	}
	viewMove(t, r, p, "kanban", move("1"), "stale", records.ErrVersionConflict)
	viewMove(t, r, p, "kanban", move("2"), "reorder", nil)
	read(selected, 3, "Fourth", "First", "Second", "Other", "Third")
	// The requested anchor is outside the destination. Roll the whole move back.
	bad := `{"object":"Deal","groupBy":"phase","id":"` + rows[0].ID + `","version":1,"value":"b","position":{"boardVersion":3,"after":"` + rows[1].ID + `"}}`
	viewMove(t, r, p, "kanban", bad, "invalid-anchor", records.ErrVersionConflict)
	read(selected, 3, "Fourth", "First", "Second", "Other", "Third")
	selected.Query.Sort = []records.QuerySort{{Field: "name"}}
	if _, err := r.Kanban(ctx, p, selected); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("accepted competing order", err)
	}
	selected.Manual = false
	read(selected, 0, "First", "Fourth", "Other", "Second", "Third")
	// Even the unassigned column must bind to a single-choice enum.
	invalid := presentation.Board{Object: "Deal", GroupBy: "flag", Query: records.Query{Fields: []string{}}, Columns: []presentation.Column{{Value: nil}}}
	for _, manual := range []bool{false, true} {
		invalid.Manual = manual
		if _, err := r.Kanban(ctx, p, invalid); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("checkbox board", manual, err)
		}
	}
	// A choice and null are distinct. Changing the other board's grouping
	// field must leave this board's revision alone.
	firstTier := `{"object":"Deal","groupBy":"tier","id":"` + rows[0].ID + `","version":1,"value":"first","position":{"boardVersion":1}}`
	viewMove(t, r, p, "kanban", firstTier, "tier", nil)
	empty := `{"object":"Deal","groupBy":"tier","id":"` + rows[0].ID + `","version":2,"value":null,"position":{"boardVersion":2}}`
	viewMove(t, r, p, "kanban", empty, "empty", nil)
	selected.Manual, selected.Query.Sort = true, nil
	// Writing the same grouping value must keep the active rank.
	if _, err := r.Update(ctx, p, "Deal", rows[1].ID, records.Change{Version: 1, Values: map[string]any{"phase": "a"}}); err != nil {
		t.Fatal(err)
	}
	read(selected, 3, "Fourth", "First", "Second", "Other", "Third")
	// An ordinary edit can remove a preceding row without changing board
	// order. Resume after the same record, regardless of its current offset.
	selected.Query.Limit = 2
	first = read(selected, 3, "Fourth", "First")
	selected.Columns[0].Cursor = first.NextCursor
	leave := func(id string, version int64) {
		t.Helper()
		if _, err := r.Update(ctx, p, "Deal", id, records.Change{Version: version, Values: map[string]any{"phase": "b"}}); err != nil {
			t.Fatal(err)
		}
	}
	leave(rows[3].ID, 1)
	read(selected, 3, "Second", "Other")
	leave(rows[0].ID, 3)
	if _, err := r.Kanban(ctx, p, selected); !errors.Is(err, records.ErrVersionConflict) {
		t.Fatal("continued through an absent card", err)
	}
	// A status change outside the board drops only that field's old rank.
	// Reopening does not bring back the former position.
	if _, err := r.Update(ctx, p, "Deal", rows[0].ID, records.Change{Version: 4, Values: map[string]any{"phase": "a"}}); err != nil {
		t.Fatal(err)
	}
	selected.Columns[0].Cursor = ""
	selected.Query.Limit = 20
	read(selected, 3, "Second", "Other", "Third", "First")
	if err := r.run(ctx, p, func(tx *recordTx) error {
		var phase, flag int
		err := tx.QueryRow(ctx, "SELECT count(*) FILTER (WHERE field_key='phase'),count(*) FILTER (WHERE field_key='flag') FROM "+
			boardPositions+" WHERE record_id=$1", rows[0].ID).Scan(&phase, &flag)
		if phase != 0 || flag != 1 {
			t.Fatalf("unexpected positions after reopening: phase=%d flag=%d", phase, flag)
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

func TestPresentationManualBoardRights(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, pipelineFiles(`{"fields":{"phase":{"type":"enum","settings":{"options":["a","b"]}}}}`))
	reader := discussionMember(t, r, admin, "boardreader")
	role := fCreate(t, r, admin, "Role", map[string]any{"key": "boardreader", "name": "Reader", "users": []any{map[string]any{"id": reader.SubjectID}}})
	policy := metadata.ObjectACL{Grants: []metadata.RoleGrant{
		{RoleID: role.ID, Action: "read", Scope: "all"},
		{RoleID: role.ID, Action: "update", Scope: "all", Fields: []string{"name"}},
	}}
	if err := r.publishACL(ctx, admin, "Deal", policy); err != nil {
		t.Fatal(err)
	}
	first := fCreate(t, r, admin, "Deal", map[string]any{"name": "First", "phase": "a"})
	second := fCreate(t, r, admin, "Deal", map[string]any{"name": "Second", "phase": "a"})
	move := presentation.BoardMove{
		Target: presentation.Target{Object: "Deal", ID: second.ID, Version: 1}, GroupBy: "phase", Value: "a",
		Position: &presentation.BoardPosition{Before: first.ID, BoardVersion: 1},
	}
	if _, err := r.MoveBoard(ctx, reader, move); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("name-only editor reordered the board", err)
	}
	if _, err := r.MoveBoard(ctx, admin, move); err != nil {
		t.Fatal(err)
	}
	b := presentation.Board{Object: "Deal", GroupBy: "phase", Manual: true,
		Columns: []presentation.Column{{Value: "a"}}, Query: records.Query{Fields: []string{"name"}}}
	board, err := r.Kanban(ctx, reader, b)
	if err != nil || board.BoardVersion != 2 || len(board.Columns[0].Items) != 2 || board.Columns[0].Items[0].ID != second.ID {
		t.Fatal(board, err)
	}
}

func TestPresentationManualBoardPipeline(t *testing.T) {
	ctx := t.Context()
	r, _, p := recordFixture(t, pipelineFiles(pipelineDeal))
	first := fCreate(t, r, p, "Deal", map[string]any{"name": "First"})
	second := fCreate(t, r, p, "Deal", map[string]any{"name": "Second"})
	ref := records.Ref{Object: "Deal", ID: first.ID}
	body := `{"object":"Deal","groupBy":"stage","id":"` + first.ID + `","version":1,"value":"work","position":{"boardVersion":1,"modelRevision":"` + r.snapshot().Digest() + `","values":{"amount":10}`
	viewMove(t, r, p, "kanban", body+`,"before":"`+second.ID+`"}}`, "outside", records.ErrVersionConflict)
	history, err := r.Pipeline(ctx, p, ref, 0)
	if err != nil || history.Stage != "new" || len(history.History) != 1 {
		t.Fatal("failed position must roll back entry, effects and visits", history, err)
	}
	for range 2 {
		row := viewMove(t, r, p, "kanban", body+`}}`, "move", nil)
		if row.Version != 2 || row.Values["stage"] != "work" || row.Values["ownerId"] != p.SubjectID {
			t.Fatal(row)
		}
	}
	reorder := `{"object":"Deal","groupBy":"stage","id":"` + first.ID + `","version":2,"value":"work","position":{"boardVersion":2}}`
	viewMove(t, r, p, "kanban", reorder, "reorder", nil)
	history, err = r.Pipeline(ctx, p, ref, 0)
	if err != nil || history.Stage != "work" || len(history.History) != 2 || history.Version != 2 {
		t.Fatal("reorder must not apply the transition twice", history, err)
	}
}
