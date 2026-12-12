package bulk

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
)

type streamFixture struct {
	fixture
	pages []json.RawMessage
	req   jobs.Request
	reads int
}

func (f *streamFixture) StageBulkImport(ctx context.Context, p access.Principal, object string, req jobs.Request, _ int, read InputPages) (jobs.Job, error) {
	f.req = req
	for {
		v, err := read()
		if err == io.EOF {
			break
		}
		if err != nil {
			return jobs.Job{}, err
		}
		f.pages = append(f.pages, append(json.RawMessage(nil), v...))
	}
	return jobs.Job{ID: jobID, Kind: req.Kind, Group: req.Group, SubjectID: req.SubjectID, Payload: req.Payload, Token: token}, nil
}
func (f *streamFixture) BulkImportPage(ctx context.Context, p access.Principal, object string, j jobs.Job, index int) (json.RawMessage, error) {
	f.reads++
	if index < 0 || index >= len(f.pages) {
		return nil, jobs.ErrInvalid
	}
	return f.pages[index], nil
}

type failRead struct{ t *testing.T }

func (f failRead) Read([]byte) (int, error) { f.t.Fatal("read input without ACL"); return 0, io.EOF }

func TestStreamInputIsBoundedAndOnlyReferencedInternally(t *testing.T) {
	f := &streamFixture{fixture: fixture{actor: access.Principal{SubjectID: actorID}, allowed: true}}
	s := New(f)
	value := strings.Repeat("x", 550<<10)
	src := `{"values":{"name":"first","text":"` + value + `"}}` + "\n" + `{"values":{"name":"next","text":"` + value + `"}}`
	j, err := s.SubmitStream(t.Context(), f.actor, "Note", 0, "key", strings.NewReader(src))
	if err != nil || len(f.pages) != 2 || len(j.Payload) > 1024 || f.req.DedupKey != "key" {
		t.Fatal(len(f.pages), len(j.Payload), err)
	}
	if ValidateRequest(ImportKind, j.Payload) == nil {
		t.Fatal("internal descriptor allowed in public submission")
	}
	for i := range 2 {
		if len(f.pages[i]) > MaxBytes {
			t.Fatal("oversized stored page")
		}
		step, err := s.Import(t.Context(), j)
		if err != nil || !step.Committed || step.Processed != 1 || step.Done != (i == 1) || f.reads != i+1 {
			t.Fatal(i, step, err)
		}
		j.Checkpoint = step.Checkpoint
		j.Processed += step.Processed
	}
	if len(f.writes) != 2 || f.writes[0] != 0 || f.writes[1] != 1 {
		t.Fatal(f.writes)
	}
}
func TestStreamRejectsIncompleteMalformedAndOversizedInputBeforeEnqueue(t *testing.T) {
	f := &streamFixture{fixture: fixture{actor: access.Principal{SubjectID: actorID}}}
	s := New(f)
	if _, err := s.SubmitStream(t.Context(), f.actor, "Note", 1, "key", failRead{t}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal(err)
	}
	f.allowed = true
	for _, input := range []string{"", "\n", `{"values":{},"id":"bad"}`, `{"values":{"x":1,"x":2}}`, "{\"values\":{}}\n{"} {
		if _, err := s.SubmitStream(t.Context(), f.actor, "Note", 1, "", strings.NewReader(input)); !errors.Is(err, jobs.ErrInvalid) {
			t.Fatal(input, err)
		}
	}
	if _, err := s.SubmitStream(t.Context(), f.actor, "Note", 1, "", strings.NewReader(strings.Repeat("x", MaxBytes+20))); !errors.Is(err, ErrTooLarge) {
		t.Fatal(err)
	}
	if len(f.pages) > 0 || f.req.Group != "" {
		t.Fatal("accepted partial input")
	}
}

func TestStreamBudgetCountsTheCompleteBody(t *testing.T) {
	lines := strings.Repeat(`{"values":{}}`+"\n", 4)
	if err := spoolInput(t.Context(), strings.NewReader(lines), io.Discard, &streamInput{Batch: 2}, int64(len(lines)-1)); !errors.Is(err, ErrTooLarge) {
		t.Fatal(err)
	}
	info := streamInput{Batch: 2}
	if err := spoolInput(t.Context(), strings.NewReader(lines), io.Discard, &info, int64(len(lines))); err != nil || info.Rows != 4 || info.Pages != 2 {
		t.Fatal(info, err)
	}
}

func TestStreamPageSizeDoesNotLimitFile(t *testing.T) {
	const line = `{"values":{"name":"row"}}` + "\n"
	actor := access.Principal{SubjectID: actorID}
	if _, err := New(nil).SubmitStream(t.Context(), actor, "Note", 201, "", failRead{t}); !errors.Is(err, jobs.ErrInvalid) {
		t.Error("oversized page", err)
	}
	for _, tc := range []struct{ batch, want int }{{0, 50}, {200, 200}} {
		f := &streamFixture{fixture: fixture{actor: actor, allowed: true}}
		s := New(f)
		j, err := s.SubmitStream(t.Context(), f.actor, "Note", tc.batch, "", strings.NewReader(strings.Repeat(line, 201)))
		if err != nil {
			t.Fatal(err)
		}
		for i := 0; i < 201; i += tc.want {
			step, err := s.Import(t.Context(), j)
			if err != nil || step.Processed != int64(min(201-i, tc.want)) || step.Done != (i+tc.want >= 201) {
				t.Fatal(i, step, err)
			}
			j.Processed += step.Processed
			j.Checkpoint = step.Checkpoint
		}
		if len(f.writes) != 201 {
			t.Fatal("stream truncated", len(f.writes))
		}
	}
}
