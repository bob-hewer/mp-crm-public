package bulk

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
)

const actorID = "afae0a6c-7220-42f0-a09c-b3dd46b4dd92"
const jobID = "ea5f962b-241a-4621-a9cd-3b4cdc1ee374"
const token = "41be3c2a-81b8-4ed8-83a8-fb4bc41fb512"

func recordID(n int) string { return fmt.Sprintf("00000000-0000-4000-8000-%012d", n) }

type fixture struct {
	actor           access.Principal
	allowed         bool
	rows            map[string]records.Row
	projectionReads int
	writes          []int
	last            string
	commits         []jobs.Step
	commitErr       error
}

func (f *fixture) CanBulkRecord(_ context.Context, p access.Principal, object, action string) error {
	if !f.allowed || (p.SubjectID != f.actor.SubjectID || p.KeyID != "") {
		return records.ErrForbidden
	}
	if object != "Note" || action != "read" && action != "create" {
		return records.ErrForbidden
	}
	return nil
}
func (f *fixture) CreateBulkPage(_ context.Context, p access.Principal, object string, j jobs.Job, rows []map[string]any, step jobs.Step) (jobs.Step, error) {
	if p.SubjectID != f.actor.SubjectID || j.ID != jobID || j.Token != token || object != "Note" {
		return jobs.Step{}, records.ErrForbidden
	}
	if step.Committed || step.Processed != int64(len(rows)) {
		return jobs.Step{}, jobs.ErrInvalid
	}
	if f.commitErr != nil {
		return jobs.Step{}, f.commitErr
	}
	f.commits = append(f.commits, step)
	start := int(j.Processed)
	for i, v := range rows {
		f.writes = append(f.writes, start+i)
		if v["name"] == "" {
			return jobs.Step{}, records.ErrInvalid
		}
	}
	return step, nil
}
func (*fixture) PublishBulkRoles(context.Context) error { return nil }
func (f *fixture) BulkIDsAfter(_ context.Context, p access.Principal, object, after string, limit int) ([]string, error) {
	f.last = after
	var ids []string
	for i := 1; i <= len(f.rows) && len(ids) < limit; i++ {
		k := recordID(i)
		if k > after {
			ids = append(ids, k)
		}
	}
	return ids, nil
}
func (f *fixture) ExportRows(_ context.Context, p access.Principal, object string, ids []string) ([]records.Row, error) {
	f.projectionReads++
	if !f.allowed || p.SubjectID != f.actor.SubjectID || object != "Note" {
		return nil, records.ErrForbidden
	}
	rows := make([]records.Row, 0, len(ids))
	for _, id := range ids {
		if r, ok := f.rows[id]; ok {
			rows = append(rows, r)
		}
	}
	return rows, nil
}
func makeJob(kind string, input string) jobs.Job {
	return jobs.Job{ID: jobID, Token: token, Group: Group, Kind: kind, SubjectID: actorID, Payload: json.RawMessage(input)}
}

func TestImportChunksAndActor(t *testing.T) {
	f := &fixture{actor: access.Principal{SubjectID: actorID}, allowed: true}
	s := New(f)
	var rows []string
	for range 51 {
		rows = append(rows, `{"values":{"name":"text"}}`)
	}
	j := makeJob(ImportKind, `{"object":"Note","rows":[`+strings.Join(rows, ",")+`]}`)
	a, err := s.Import(t.Context(), j)
	if err != nil || a.Done || a.Processed != 50 || len(f.writes) != 50 || !a.Committed || len(f.commits) != 1 || string(f.commits[0].Checkpoint) != string(a.Checkpoint) {
		t.Fatal(a, err)
	}
	j.Checkpoint = a.Checkpoint
	j.Processed = a.Processed
	b, err := s.Import(t.Context(), j)
	if err != nil || !b.Done || b.Processed != 1 || f.writes[50] != 50 {
		t.Fatal(b, err)
	}
	f.commitErr = jobs.ErrLeaseLost
	if stale, err := s.Import(t.Context(), j); !errors.Is(err, jobs.ErrLeaseLost) || stale.Committed || len(f.writes) != 51 {
		t.Fatal(stale, err)
	}
	f.allowed = false
	if _, err = s.Import(t.Context(), j); !errors.Is(err, jobs.ErrPermanent) {
		t.Fatal("revocation not terminal", err)
	}
}
func TestExportBoundsAndReauthorization(t *testing.T) {
	f := &fixture{actor: access.Principal{SubjectID: actorID}, allowed: true, rows: map[string]records.Row{}}
	for i := 1; i <= 3; i++ {
		id := recordID(i)
		f.rows[id] = records.Row{ID: id, Version: 1, Values: map[string]any{"name": "private-value"}}
	}
	s := New(f)
	j := makeJob(ExportKind, `{"object":"Note","batchSize":2}`)
	a, err := s.Export(t.Context(), j)
	if err != nil || a.Done || a.Processed != 2 || strings.Contains(string(a.Result), "private-value") {
		t.Fatal(a, err)
	}
	if f.projectionReads != 1 {
		t.Errorf("export issued %d projection reads for one page", f.projectionReads)
	}
	rows, err := s.Result(t.Context(), f.actor, a.Result)
	if err != nil || len(rows) != 2 || rows[0].Values["name"] != "private-value" {
		t.Fatal(rows, err)
	}
	if f.projectionReads != 2 {
		t.Errorf("export and result issued %d projection reads for one page each", f.projectionReads)
	}
	j.Checkpoint = a.Checkpoint
	b, err := s.Export(t.Context(), j)
	if err != nil || !b.Done || b.Processed != 1 || f.last != recordID(2) {
		t.Fatal(b, err)
	}
	f.rows[recordID(1)] = records.Row{ID: recordID(1), Version: 1, Values: map[string]any{}}
	if got, e := s.Result(t.Context(), f.actor, a.Result); !errors.Is(e, records.ErrConflict) || len(got) != 0 {
		t.Fatal("changed field projection served", got, e)
	}
	f.allowed = false
	if got, e := s.Result(t.Context(), f.actor, a.Result); e == nil || len(got) != 0 {
		t.Fatal("revoked file served", got, e)
	}
}
func TestExportLimitsEncodedPageByBytes(t *testing.T) {
	f := &fixture{actor: access.Principal{SubjectID: actorID}, allowed: true, rows: map[string]records.Row{}}
	for i := 1; i <= 2; i++ {
		id := recordID(i)
		f.rows[id] = records.Row{ID: id, Version: 1, Values: map[string]any{"name": strings.Repeat("x", 600*1024)}}
	}
	s := New(f)
	j := makeJob(ExportKind, `{"object":"Note","ids":["`+recordID(2)+`","`+recordID(1)+`"]}`)
	a, err := s.Export(t.Context(), j)
	if err != nil || a.Done || a.Processed != 1 {
		t.Fatal(a, err)
	}
	rows, err := s.Result(t.Context(), f.actor, a.Result)
	if err != nil || len(rows) != 1 || rows[0].ID != recordID(2) {
		t.Fatal("selected IDs reordered or oversized", err)
	}
	j.Checkpoint = a.Checkpoint
	b, err := s.Export(t.Context(), j)
	if err != nil || !b.Done || b.Processed != 1 {
		t.Fatal(b, err)
	}
}
func TestValidateBulkSchema(t *testing.T) {
	for _, test := range []struct{ kind, text string }{
		{ImportKind, `{"object":"User","rows":[{"values":{},"id":"x"}]}`}, {ImportKind, `{"object":"Note","rows":[]}`},
		{ExportKind, `{"object":"Note","ids":null}`}, {ExportKind, `{"object":"Note","ids":[]}`}, {ExportKind, `{"object":"Note","ids":["` + recordID(1) + `","` + recordID(1) + `"]}`},
		{ExportKind, `{"object":"Note","batchSize":201}`}, {ExportKind, `{"object":"Note","object":"Other"}`},
		{ImportKind, `{"object":"Note","rows":[{"values":{"secret":"` + strings.Repeat("x", 1<<20) + `"}}]}`},
	} {
		if ValidateRequest(test.kind, []byte(test.text)) == nil {
			t.Fatalf("invalid input accepted for %s", test.kind)
		}
	}
}

func TestWorkerAcceptsValidPayloadAfterDatabaseJSONFormatting(t *testing.T) {
	f := &fixture{actor: access.Principal{SubjectID: actorID}, allowed: true}
	const prefix = `{"object":"Note","rows":[{"values":{"name":"`
	const end = `"}}]}`
	raw := prefix + strings.Repeat("x", MaxBytes-len(prefix+end)) + end
	if err := ValidateRequest(ImportKind, json.RawMessage(raw)); err != nil {
		t.Fatal(err)
	}
	// PostgreSQL jsonb adds insignificant spaces when it returns stored input.
	formatted := strings.Replace(raw, `"object":"Note","rows":[`, `"rows": [`, 1)
	formatted = strings.TrimSuffix(formatted, "}") + `, "object": "Note"}`
	if len(formatted) <= MaxBytes {
		t.Fatal("fixture sizes", len(formatted), len(raw))
	}
	j := makeJob(ImportKind, formatted)
	if step, err := New(f).Import(t.Context(), j); err != nil || !step.Done || step.Processed != 1 {
		t.Fatal(step, err)
	}
	if err := ValidateRequest(ImportKind, j.Payload); !errors.Is(err, jobs.ErrInvalid) {
		t.Fatal("wire limit relaxed", err)
	}
}

func (f *fixture) StageBulkImport(context.Context, access.Principal, string, jobs.Request, int, InputPages) (jobs.Job, error) {
	panic("unexpected staged import")
}
func (f *fixture) BulkImportPage(context.Context, access.Principal, string, jobs.Job, int) (json.RawMessage, error) {
	panic("unexpected staged page")
}

func TestRootLimitsAndQueuedPayloads(t *testing.T) {
	ids := make([]string, 10_001)
	rows := make([]map[string]any, len(ids))
	for i := range ids {
		ids[i] = recordID(i + 1)
		rows[i] = map[string]any{"values": map[string]any{"name": "old"}}
	}
	// Linked IDs in a root's values do not consume additional record slots.
	links := make([]map[string]string, 201)
	for i := range links {
		links[i] = map[string]string{"id": ids[i]}
	}
	rows[0] = map[string]any{"values": map[string]any{"name": "first", "links": links}}
	for _, kind := range []string{ImportKind, ExportKind} {
		t.Run(kind, func(t *testing.T) {
			ctx := t.Context()
			f := &fixture{actor: access.Principal{SubjectID: actorID}, allowed: true, rows: map[string]records.Row{}}
			service := New(f)
			payload := func(n, batch int) json.RawMessage {
				input := map[string]any{"object": "Note", "batchSize": batch}
				if kind == ImportKind {
					input["rows"] = rows[:n]
				} else {
					input["ids"] = ids[:n]
				}
				raw, err := json.Marshal(input)
				if err != nil {
					t.Fatal(err)
				}
				return raw
			}
			for _, tc := range []struct {
				n, batch int
				accept   bool
			}{
				{200, 1, true}, {200, 100, true}, {200, 101, true}, {200, 200, true},
				{201, 1, false}, {201, 200, false}, {1, 0, false}, {1, 201, false}, {10_000, 50, false},
			} {
				raw := payload(tc.n, tc.batch)
				if err := ValidateRequest(kind, raw); (err == nil) != tc.accept {
					t.Errorf("validation %+v: %v", tc, err)
				}
				if err := service.Authorize(ctx, f.actor, kind, raw); (err == nil) != tc.accept {
					t.Errorf("submission %+v: %v", tc, err)
				}
			}
			// Workers may resume pre-upgrade JSON inputs from the former 10,000
			// root limit. Exercise the last checkpoint without reprocessing the prefix.
			for _, n := range []int{201, 10_000} {
				j := makeJob(kind, string(payload(n, 100)))
				j.Processed = int64((n - 1) / 100 * 100)
				j.Checkpoint = json.RawMessage(fmt.Sprintf(`{"index":%d}`, j.Processed))
				var step jobs.Step
				var err error
				if kind == ImportKind {
					step, err = service.Import(ctx, j)
				} else {
					for _, id := range ids[j.Processed:n] {
						f.rows[id] = records.Row{ID: id, Version: 1}
					}
					step, err = service.Export(ctx, j)
				}
				if err != nil || !step.Done || j.Processed+step.Processed != int64(n) {
					t.Error("legacy job", n, step.Processed, err)
				}
			}
			if _, _, _, err := start(makeJob(kind, string(payload(10_001, 100))), kind); !errors.Is(err, jobs.ErrPermanent) {
				t.Fatal("unbounded stored payload", err)
			}
		})
	}
}

func (*fixture) VisibleImportIssues(context.Context, access.Principal, []records.FieldError) []records.FieldError {
	return nil
}
