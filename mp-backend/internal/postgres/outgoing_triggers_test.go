package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/pipelines"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

type outgoingScenario struct {
	*workflowFixture
	server replayHTTP
	got    []workflows.HTTPPayload
}

func watchOutgoing(f *workflowFixture) *outgoingScenario {
	s := &outgoingScenario{workflowFixture: f}
	s.server = outgoingServer(f.T, f, func(_ context.Context, _ string, p workflows.HTTPPayload) (workflows.HTTPResponse, error) {
		s.got = append(s.got, p)
		return workflows.HTTPResponse{Status: 204}, nil
	})
	return s
}

func (s *outgoingScenario) createRule(input string) integrations.OutgoingRule {
	s.Helper()
	status, body, err := s.server.execute(s.T, "POST", outgoingPath, input, "")
	var rule integrations.OutgoingRule
	if err != nil || status != 201 || json.Unmarshal([]byte(body), &rule) != nil || !records.ValidID(rule.ID) {
		s.Fatal("save outgoing webhook", status, err)
	}
	return rule
}

func (s *outgoingScenario) receive(count int) {
	s.Helper()
	s.got = nil
	ctx := s.Context()
	for {
		j, err := s.queue.Claim(ctx, []string{integrations.OutgoingKind}, time.Minute)
		if errors.Is(err, jobs.ErrEmpty) {
			break
		}
		if err != nil {
			s.Fatal(err)
		}
		s.finishDelivery(j)
	}
	if len(s.got) != count {
		s.Fatalf("got %d requests, want %d", len(s.got), count)
	}
}

func (s *outgoingScenario) record(event string) workflows.HTTPRecord {
	s.Helper()
	s.receive(1)
	var body workflows.HTTPRecord
	if err := json.Unmarshal(s.got[0].Body, &body); err != nil || body.Event != event || body.Timestamp.IsZero() {
		s.Fatal(event, body.Event, err)
	}
	return body
}

func TestOutgoingTransitionOnce(t *testing.T) {
	s := watchOutgoing(workflowDB(t))
	const conditions = `"conditions":[
		{"events":["update"],"fields":["qty"],"beforeFilter":{"field":"qty","op":"eq","value":1},"filter":{"field":"qty","op":"eq","value":2}},
		{"events":["update"],"beforeFilter":{"field":"qty","op":"eq","value":1},"filter":{"field":"qty","op":"eq","value":2}}
	]`
	rule := s.createRule(strings.Replace(outgoingInput, `"events":["create"]`, conditions, 1))
	path := outgoingPath + "/" + rule.ID
	status, body, err := s.server.execute(t, "GET", path, "", "")
	var edit map[string]any
	if status != 200 || err != nil || json.Unmarshal([]byte(body), &edit) != nil {
		t.Fatal("reopen", status, err)
	}
	delete(edit, "id")
	edit["label"] = "Edited"
	raw, err := json.Marshal(edit)
	if err != nil {
		t.Fatal(err)
	}
	status, body, err = s.server.execute(t, "PUT", path, string(raw), "")
	var saved integrations.OutgoingRule
	if status != 200 || err != nil || json.Unmarshal([]byte(body), &saved) != nil || saved.Revision != 2 || len(saved.Trigger.Conditions) != 2 {
		t.Fatal("edit", status, err)
	}
	row := fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": "Order 10", "qty": 1})
	for _, qty := range []int{2, 3, 2} {
		var err error
		row, err = s.Update(t.Context(), s.admin, "Note", row.ID, records.Change{Version: row.Version, Values: map[string]any{"qty": qty}})
		if err != nil {
			t.Fatal(err)
		}
	}
	delivered := s.record("update")
	if delivered.ID != row.ID || len(delivered.Data) != 1 || delivered.Data["name"] != "Order 10" {
		t.Fatal("watched field leaked into selected request fields")
	}
}

func TestOutgoingRecordLifecycle(t *testing.T) {
	s := watchOutgoing(workflowDB(t))
	const conditions = `"conditions":[
		{"events":["delete","restore"],"filter":{"field":"qty","op":"eq","value":1}}
	]`
	s.createRule(strings.Replace(outgoingInput, `"events":["create"]`, conditions, 1))
	s.createRule(strings.NewReplacer(`"create"`, `"purge"`, `"bodyMode":"fields","bodyFields":["name"]`, `"bodyMode":"raw","rawBody":"Erased {{context.id}}"`).Replace(outgoingInput))
	ctx := t.Context()
	row := fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": "Order 10", "qty": 1})
	for i := 0; i < 2; i++ {
		if err := s.Delete(ctx, s.admin, "Note", row.ID, row.Version); err != nil {
			t.Fatal(err)
		}
		if body := s.record("delete"); body.Data["name"] != "Order 10" {
			t.Fatal(body)
		}
		if i == 0 {
			var err error
			row, err = s.Restore(ctx, s.admin, "Note", row.ID, row.Version+1)
			if err != nil {
				t.Fatal(err)
			}
			if body := s.record("restore"); body.ID != row.ID {
				t.Fatal(body)
			}
		}
	}
	if err := s.Purge(ctx, s.admin, "Note", row.ID, row.Version+1); err != nil {
		t.Fatal(err)
	}
	s.receive(1)
	if string(s.got[0].Body) != "Erased "+row.ID {
		t.Fatal("missing purge context")
	}
}

func TestOutgoingViewSignal(t *testing.T) {
	ctx := t.Context()
	s := watchOutgoing(workflowDB(t))
	const conditions = `"conditions":[
		{"events":["read"],"filter":{"field":"qty","op":"eq","value":1}},
		{"events":["read"],"filter":{"field":"name","op":"eq","value":"Order"}}
	]`
	before, err := s.EditorPage(ctx, s.admin, "Note", "", nil, "")
	if err != nil || before.Schema.ObserveView {
		t.Fatal(err)
	}
	s.createRule(strings.Replace(outgoingInput, `"events":["create"]`, conditions, 1))
	after, err := s.EditorPage(ctx, s.admin, "Note", "", nil, before.ETag)
	if err != nil || after.Unchanged || !after.Schema.ObserveView {
		t.Fatal("missing view notification", err)
	}
	schema, err := s.RecordSchema(ctx, s.admin, "Note")
	if err != nil || !schema.ObserveView {
		t.Fatal(err)
	}
	row := fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": "Order", "qty": 1})
	other := fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": "Skip", "qty": 2})
	if _, err := s.Get(ctx, s.admin, "Note", row.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.ObserveRecord(ctx, s.admin, records.Ref{Object: "Note", ID: other.ID}, "filtered"); err != nil {
		t.Fatal(err)
	}
	s.receive(0)
	for range 2 {
		if err := s.ObserveRecord(ctx, s.admin, records.Ref{Object: "Note", ID: row.ID}, "opening"); err != nil {
			t.Fatal(err)
		}
	}
	if body := s.record("read"); body.ID != row.ID {
		t.Fatal(body)
	}
}

func TestOutgoingPipelineTransitionOnce(t *testing.T) {
	ctx := t.Context()
	r, pool, admin := recordFixture(t, pipelineFiles(pipelineDeal))
	queue, err := (&Service{sessionPool: pool}).OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	s := watchOutgoing(&workflowFixture{t, r, pool, admin, queue})
	input := strings.NewReplacer(`"Note"`, `"Deal"`, `"events":["create"]`, `"pipeline":true,"events":["update"],"fields":["stage"]`,
		`"bodyMode":"fields","bodyFields":["name"]`, `"bodyMode":"raw","rawBody":"{{context.from}} to {{context.to}}"`).Replace(outgoingInput)
	s.createRule(input)
	row := fCreate(t, s.RecordRepository, admin, "Deal", map[string]any{"name": "Invoice"})
	ref := records.Ref{Object: "Deal", ID: row.ID}
	cmd := pipelines.Command{ModelRevision: r.snapshot().Digest(), Version: row.Version, To: "work", Values: map[string]any{"amount": 10}}
	for _, preview := range []bool{true, false} {
		if _, err := s.Transition(ctx, admin, ref, cmd, preview); err != nil {
			t.Fatal(err)
		}
		if preview {
			s.receive(0)
		}
	}
	s.receive(1)
	if string(s.got[0].Body) != "new to work" {
		t.Fatal("wrong transition context")
	}
	example := strings.Replace(input, "{", `{"recordId":"`+row.ID+`",`, 1)
	code, raw, err := s.server.execute(t, "POST", outgoingPath+"/preview", example, "")
	var preview integrations.OutgoingExample
	if err != nil || code != 200 || json.Unmarshal([]byte(raw), &preview) != nil || preview.Body != "new to work" || len(s.got) != 1 {
		t.Fatal("preview lost the transition context or sent a request", err)
	}
	for _, mode := range []string{`"bodyMode":"record"`, `"bodyMode":"fields","bodyFields":["name"]`} {
		sample := strings.Replace(example, `"bodyMode":"raw","rawBody":"{{context.from}} to {{context.to}}"`, mode, 1)
		code, raw, err := s.server.execute(t, "POST", outgoingPath+"/preview", sample, "")
		var record workflows.HTTPRecord
		if err != nil || code != 200 || json.Unmarshal([]byte(raw), &preview) != nil || json.Unmarshal([]byte(preview.Body), &record) != nil ||
			record.Event != "test" || !record.Timestamp.Equal(preview.PreparedAt) || record.ID != row.ID || record.Data["name"] != "Invoice" {
			t.Fatal("pipeline preview did not use the test envelope", mode, record, err)
		}
		count := len(s.got)
		send := strings.Replace(sample, "{", fmt.Sprintf(`{"version":%d,"preparedAt":"%s",`, preview.Version, preview.PreparedAt.Format(time.RFC3339Nano)), 1)
		code, _, err = s.server.execute(t, "POST", outgoingPath+"/test", send, "")
		if err != nil || code != 200 || len(s.got) != count+1 || string(s.got[count].Body) != preview.Body {
			t.Fatal("pipeline test differed from preview", mode, err)
		}
	}
}

func TestOutgoingSchedule(t *testing.T) {
	s := watchOutgoing(workflowDB(t))
	input := strings.NewReplacer(`"record"`, `"object"`, `"events":["create"]`, `"startAt":"2020-02-04T12:00:00Z"`,
		`"bodyMode":"fields","bodyFields":["name"]`, `"bodyMode":"raw","rawBody":"Report {{context.actor}}"`).Replace(outgoingInput)
	rule := s.createRule(input)
	s.receive(0)
	j, err := s.queue.Claim(t.Context(), []string{integrations.OutgoingOccurrenceKind}, time.Minute)
	if err != nil || j.SubjectID != s.admin.SubjectID || rule.Revision != 1 {
		t.Fatal("missing occurrence", err)
	}
	rule = s.renameRule(rule)
	step, err := s.RunOutgoingOccurrence(t.Context(), j)
	if err != nil || !step.Committed {
		t.Fatal("occurrence not committed", err)
	}
	if _, err := s.RunOutgoingOccurrence(t.Context(), j); !errors.Is(err, jobs.ErrLeaseLost) {
		t.Fatal("replayed a spent timer", err)
	}
	s.receive(1)
	if string(s.got[0].Body) != "Report "+s.admin.SubjectID {
		t.Fatal("wrong publisher")
	}
	paused, err := s.ActivateOutgoing(t.Context(), s.admin, rule.ID, rule.Revision, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.ActivateOutgoing(t.Context(), s.admin, rule.ID, paused.Revision, true); err != nil {
		t.Fatal(err)
	}
	if _, err := s.queue.Claim(t.Context(), []string{integrations.OutgoingOccurrenceKind}, time.Minute); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal("expired single start repeated", err)
	}
}

func TestOutgoingDateField(t *testing.T) {
	ctx := t.Context()
	s := watchOutgoing(workflowDB(t))
	rule := s.createRule(strings.Replace(outgoingInput, `"events":["create"]`, `"dateField":"due","zone":"Pacific/Honolulu","offsetSeconds":-3600`, 1))
	row := fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": "Order", "due": "2020-03-04T10:00:00Z"})
	setDue := func(when any) {
		t.Helper()
		var err error
		row, err = s.Update(ctx, s.admin, "Note", row.ID, records.Change{Version: row.Version, Values: map[string]any{"due": when}})
		if err != nil {
			t.Fatal(err)
		}
	}
	claim := func() (jobs.Job, error) {
		return s.queue.Claim(ctx, []string{integrations.OutgoingOccurrenceKind}, time.Minute)
	}
	setDue("2099-04-04T10:00:00Z")
	if _, err := claim(); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal("old date retained", err)
	}
	setDue("2020-03-04T11:00:00Z")
	setDue(nil)
	if _, err := claim(); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal("cleared date retained", err)
	}
	setDue(time.Now().Add(30 * time.Minute).UTC().Format(time.RFC3339))
	if err := s.Delete(ctx, s.admin, "Note", row.ID, row.Version); err != nil {
		t.Fatal(err)
	}
	if _, err := claim(); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal("removed date retained", err)
	}
	if _, err := s.Restore(ctx, s.admin, "Note", row.ID, row.Version+1); err != nil {
		t.Fatal(err)
	}
	s.renameRule(rule)
	j, err := claim()
	if err != nil {
		t.Fatal("expected restored appointment to be due after applying the offset", err)
	}
	if _, err := s.RunOutgoingOccurrence(ctx, j); err != nil {
		t.Fatal(err)
	}
	if body := s.record("date"); body.ID != row.ID {
		t.Fatal(body)
	}
}

func TestOutgoingRelationAndAssignment(t *testing.T) {
	ctx := t.Context()
	r, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{
	"fields":{"peer":{"type":"relation"},"owner":{"type":"relation"}},
	"relations":{"peer":{"targets":["Note"]},"owner":{"targets":["User"]}}}`)}})
	if err := r.publishACL(ctx, admin, "Note", records.ObjectACL{OwnerField: "owner", Grants: []records.RoleGrant{}}); err != nil {
		t.Fatal(err)
	}
	q, err := r.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	s := watchOutgoing(&workflowFixture{t, r.RecordRepository, pool, admin, q})
	s.createRule(strings.Replace(outgoingInput, `"events":["create"]`, `"conditions":[
	{"events":["relate","unrelate"],"relationKey":"peer","targetKey":"Note"},
	{"events":["assigned"]}]`, 1))
	a := fCreate(t, s.RecordRepository, admin, "Note", map[string]any{"name": "Source"})
	b := fCreate(t, s.RecordRepository, admin, "Note", map[string]any{"name": "Target"})
	for _, add := range []bool{true, false} {
		a, err = s.ChangeLink(ctx, admin, "Note", a.ID, "peer", records.Ref{Object: "Note", ID: b.ID}, add, a.Version)
		if err != nil {
			t.Fatal(err)
		}
		if body := s.record("update"); body.ID != a.ID {
			t.Fatal(body)
		}
	}
	for _, owner := range []any{admin.SubjectID, nil} {
		a, err = s.Update(ctx, admin, "Note", a.ID, records.Change{Version: a.Version, Values: map[string]any{"ownerId": owner}})
		if err != nil {
			t.Fatal(err)
		}
	}
	if body := s.record("update"); body.ID != a.ID {
		t.Fatal(body)
	}
}

func TestOutgoingTaskEvents(t *testing.T) {
	s := watchOutgoing(workflowDB(t))
	input := strings.NewReplacer(`"Note"`, `"Task"`, `"events":["create"]`, `"conditions":[
		{"events":["task_assigned","task_rescheduled"]},
		{"events":["task_completed","task_cancelled","task_reopened"]},
		{"events":["update"],"fields":["status"],"filter":{"field":"status","op":"eq","value":"completed"}}
	]`).Replace(outgoingInput)
	s.createRule(input)
	row := fCreate(t, s.RecordRepository, s.admin, "Task", map[string]any{"name": "Send report", "assigneeId": s.admin.SubjectID})
	if body := s.record("create"); body.ID != row.ID {
		t.Fatal(body)
	}
	for _, values := range []map[string]any{{"deadline": "2032-02-02T00:00:00Z"}, {"status": "completed"}, {"status": "open"}, {"status": "cancelled"}} {
		var err error
		row, err = s.Update(t.Context(), s.admin, "Task", row.ID, records.Change{Version: row.Version, Values: values})
		if err != nil {
			t.Fatal(err)
		}
		if body := s.record("update"); body.ID != row.ID {
			t.Fatal(body)
		}
	}
}

func TestOutgoingChangesKeepOriginalEvent(t *testing.T) {
	s := watchOutgoing(workflowDB(t))
	input := strings.NewReplacer(`"events":["create"]`, `"events":["update"],"fields":["qty"]`,
		`"bodyMode":"fields","bodyFields":["name"]`, `"bodyMode":"changes"`).Replace(outgoingInput)
	s.createRule(input)
	row := fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": "Order", "qty": 1})
	for _, values := range []map[string]any{{"qty": nil}, {"name": "Renamed"}} {
		var err error
		row, err = s.Update(t.Context(), s.admin, "Note", row.ID, records.Change{Version: row.Version, Values: values})
		if err != nil {
			t.Fatal(err)
		}
	}
	body := s.record("update")
	data, _ := json.Marshal(body.Data)
	if string(data) != `{"after":{"qty":null},"before":{"qty":1}}` {
		t.Fatal("delivery does not describe the original clearing", string(data))
	}
}

func TestOutgoingBeforeFilterAccess(t *testing.T) {
	ctx := t.Context()
	r, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"qty":{"type":"integer"}}}`)}})
	editor := discussionMember(t, r, admin, "editor@example.org")
	role := fCreate(t, r, admin, "Role", map[string]any{"name": "Writer", "key": "writer", "users": []any{map[string]any{"id": editor.SubjectID}}})
	grant := func(history bool) {
		t.Helper()
		grants := []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}, {RoleID: role.ID, Action: "update", Scope: "all"}}
		if history {
			grants = append(grants, records.RoleGrant{RoleID: role.ID, Action: "read_feed", Scope: "all"})
		}
		if err := r.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: grants}); err != nil {
			t.Fatal(err)
		}
	}
	grant(false)
	r.publishAdminPolicy(t, "outgoing", `{"writer":{"read":{},"update":{}}}`)
	q, err := r.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	s := watchOutgoing(&workflowFixture{t, r.RecordRepository, pool, admin, q})
	input := strings.Replace(outgoingInput, `"events":["create"]`, `"events":["update"],"beforeFilter":{"field":"qty","op":"eq","value":1}`, 1)
	s.server.actor = editor
	if _, _, err := s.server.execute(t, "POST", outgoingPath, input, ""); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("configured a filter without history access", err)
	}
	grant(true)
	s.createRule(input)
	row := fCreate(t, r, admin, "Note", map[string]any{"name": "Order", "qty": 1})
	update := func(name string) {
		t.Helper()
		row, err = s.Update(ctx, editor, "Note", row.ID, records.Change{Version: row.Version, Values: map[string]any{"name": name}})
		if err != nil {
			t.Fatal(err)
		}
	}
	update("Allowed")
	grant(false)
	s.receive(0)
	update("Disallowed")
	grant(true)
	s.receive(0)
	update("Allowed again")
	if body := s.record("update"); body.Data["name"] != "Allowed again" {
		t.Fatal(body)
	}
}

func TestOutgoingRepeatingSchedule(t *testing.T) {
	ctx := t.Context()
	s := watchOutgoing(workflowDB(t))
	request := func(trigger string) string {
		return strings.NewReplacer(`"record"`, `"object"`, `"events":["create"]`, trigger,
			`"bodyMode":"fields","bodyFields":["name"]`, `"bodyMode":"none"`).Replace(outgoingInput)
	}
	s.createRule(request(`"cron":"15 11 * * *","zone":"Europe/Moscow"`))
	queued := func() time.Time {
		t.Helper()
		queue, err := s.queue.ListJobs(ctx, jobs.Filter{Group: integrations.OutboundGroup, State: "queued"})
		if err != nil || len(queue) != 1 || queue[0].RunAt == nil {
			t.Fatal("expected one pending occurrence", err)
		}
		return queue[0].RunAt.UTC()
	}
	if when := queued(); when.Hour() != 8 || when.Minute() != 15 {
		t.Fatal("wrong local cron time", when)
	}
	s.createRule(request(`"startAt":"2020-01-01T00:00:00Z","intervalSeconds":3600`))
	// Advance the two due instants only in the disposable queue.
	if _, err := s.pool.Exec(ctx, "UPDATE mpcrm_jobs.jobs SET due=now() WHERE state='queued' AND kind=$1", integrations.OutgoingOccurrenceKind); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		job, err := s.queue.Claim(ctx, []string{integrations.OutgoingOccurrenceKind}, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.RunOutgoingOccurrence(ctx, job); err != nil {
			t.Fatal(err)
		}
	}
	s.receive(2)
	next, err := s.queue.ListJobs(ctx, jobs.Filter{Group: integrations.OutboundGroup, State: "queued"})
	if err != nil || len(next) != 2 {
		t.Fatal("missing next occurrences", err)
	}
	var cron, interval bool
	for _, j := range next {
		if j.RunAt == nil || j.Kind != integrations.OutgoingOccurrenceKind {
			t.Fatal("not a timer", j.Kind)
		}
		when := j.RunAt.UTC()
		cron = cron || when.Hour() == 8 && when.Minute() == 15
		interval = interval || when.Minute() == 0 && when.Second() == 0
	}
	if !cron || !interval {
		t.Fatal("lost schedule alignment")
	}
}

func TestOutgoingPendingOccurrenceKeepsOtherAddress(t *testing.T) {
	ctx := t.Context()
	s := watchOutgoing(workflowDB(t))
	input := twoDestinations()
	for _, date := range []bool{true, false} {
		config := strings.Replace(input, `"events":["create"]`, `"dateField":"due","zone":"UTC"`, 1)
		if !date {
			config = strings.NewReplacer(`"record"`, `"object"`, `"events":["create"]`, `"startAt":"2020-02-04T12:00:00Z"`, `"bodyMode":"fields","bodyFields":["name"]`, `"bodyMode":"none"`).Replace(input)
		}
		rule := s.createRule(config)
		if date {
			fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": "Dispatch", "due": "2020-02-04T12:00:00Z"})
		}
		held, err := s.queue.Claim(ctx, []string{integrations.OutgoingOccurrenceKind}, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		for _, active := range []bool{false, true} {
			rule.Additional.Active = active
			rule, err = s.SaveOutgoing(ctx, s.admin, rule.ID, rule.Revision, rule.RuleSettings)
			if err != nil {
				t.Fatal(err)
			}
		}
		if _, err := s.RunOutgoingOccurrence(ctx, held); err != nil {
			t.Fatal(err)
		}
		s.receive(1)
		if s.got[0].URL != "https://receiver.example.test/private-path" {
			t.Fatal("replayed previous occurrence to restored address")
		}
	}
}

func TestOutgoingFutureOccurrenceUsesCurrentRecipients(t *testing.T) {
	ctx := t.Context()
	s := watchOutgoing(workflowDB(t))
	input := strings.NewReplacer(`"record"`, `"object"`, `"events":["create"]`, `"startAt":"2099-02-04T12:00:00Z"`, `"bodyMode":"fields","bodyFields":["name"]`, `"bodyMode":"none"`).Replace(twoDestinations())
	rule := s.createRule(input)
	for _, active := range []bool{false, true} {
		rule.Additional.Active = active
		var err error
		rule, err = s.SaveOutgoing(ctx, s.admin, rule.ID, rule.Revision, rule.RuleSettings)
		if err != nil {
			t.Fatal(err)
		}
	}
	// Only the shared timer should exist. Advance it in the disposable queue.
	tag, err := s.pool.Exec(ctx, `UPDATE mpcrm_jobs.jobs SET due=now() WHERE state='queued' AND kind=$1`, integrations.OutgoingOccurrenceKind)
	if err != nil || tag.RowsAffected() != 1 {
		t.Fatal("duplicate timer", err)
	}
	job, err := s.queue.Claim(ctx, []string{integrations.OutgoingOccurrenceKind}, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.RunOutgoingOccurrence(ctx, job); err != nil {
		t.Fatal(err)
	}
	s.receive(2)
	if s.got[0].URL == s.got[1].URL {
		t.Fatal("future occurrence duplicated one recipient")
	}
}
