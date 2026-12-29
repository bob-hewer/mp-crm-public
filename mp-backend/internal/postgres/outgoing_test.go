package postgres

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
)

const outgoingPath = "/admin/outgoing"
const outgoingInput = `{"label":"Notify","active":true,"object":"Note","scope":"record","trigger":{"events":["create"]},
 "http":{"origin":"https://receiver.example.test","method":"POST","url":{"literal":"/private-path"},"bodyMode":"fields","bodyFields":["name"]}}`

func outgoingServer(t *testing.T, f *workflowFixture, send integrations.WorkflowRequestFunc) replayHTTP {
	t.Helper()
	var key [32]byte
	rand.Read(key[:])
	hooks, err := integrations.NewOutbound(f.RecordRepository, key[:], nil)
	if err != nil {
		t.Fatal(err)
	}
	f.RecordRepository = f.WithOutgoingRules(hooks).WithWorkflowRequests(integrations.WorkflowRequests{
		Origins: integrations.WorkflowOrigins{"https://receiver.example.test"}, Send: send,
	})
	return replayHTTP{recordhttp.Handler{Repository: f.RecordRepository, Snapshot: f.snapshot}, f.admin}
}

func TestOutgoingRuleDelivery(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	var delivered workflows.HTTPRecord
	h := outgoingServer(t, f, func(_ context.Context, id string, p workflows.HTTPPayload) (workflows.HTTPResponse, error) {
		if !records.ValidID(id) || p.Method != "POST" || p.URL != "https://receiver.example.test/private-path" ||
			json.Unmarshal(p.Body, &delivered) != nil {
			t.Fatal("invalid HTTP request")
		}
		return workflows.HTTPResponse{Status: 202, Body: "private-response"}, nil
	})
	status, body, err := h.execute(t, "POST", outgoingPath, outgoingInput, "")
	var saved struct {
		ID       string
		Revision int64
	}
	if status != 201 || err != nil || json.Unmarshal([]byte(body), &saved) != nil || saved.Revision != 1 || !records.ValidID(saved.ID) || strings.Contains(body, "private-path") {
		t.Fatal("create", status, err)
	}
	f.publish("together", `{"label":"Track","object":"Note","scope":"record","trigger":{"events":["create"]},"start":"finish","nodes":{"finish":{"kind":"end"}}}`)
	var row records.Row
	for range 2 {
		status, body, err = h.execute(t, "POST", "/records/Note", `{"values":{"name":"Order","qty":2}}`, "create-once")
		if status != 201 || err != nil || json.Unmarshal([]byte(body), &row) != nil || delivered.ID != "" {
			t.Fatal("record save", status, err)
		}
	}
	claim := func() (jobs.Job, error) { return f.queue.Claim(ctx, []string{integrations.OutgoingKind}, time.Minute) }
	job, err := claim()
	if err != nil || job.Group != integrations.OutboundGroup || strings.Contains(string(job.Payload), "private-path") {
		t.Fatal("queue", err)
	}
	step, err := f.RunOutgoing(ctx, job)
	if err != nil || !step.Done || step.Processed != 1 || delivered.ID != row.ID || delivered.Object != "Note" || delivered.Event != "create" || delivered.Timestamp.IsZero() || len(delivered.Data) != 1 || delivered.Data["name"] != "Order" {
		t.Fatal("delivery", err)
	}
	if err := f.queue.Finish(ctx, job, step); err != nil {
		t.Fatal(err)
	}
	if _, err := claim(); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal("duplicate delivery", err)
	}
	status, body, err = h.execute(t, "GET", outgoingPath+"/"+saved.ID+"/history", "", "")
	if status != 200 || err != nil || !strings.Contains(body, `"status":202`) || !strings.Contains(body, `"state":"delivered"`) || strings.Contains(body, "private-") || strings.Contains(body, "Order") {
		t.Fatal("unsafe or missing delivery history", status, err)
	}
}

func TestOutgoingRuleEditing(t *testing.T) {
	f := workflowDB(t)
	ctx := t.Context()
	calls := 0
	h := outgoingServer(t, f, func(_ context.Context, id string, p workflows.HTTPPayload) (workflows.HTTPResponse, error) {
		calls++
		if p.URL != "https://receiver.example.test/private-path" || p.Headers["X-Workflow-Region"] != "private-header" || !strings.HasPrefix(string(p.Body), "private-body ") {
			t.Fatal("editing lost saved request values")
		}
		return workflows.HTTPResponse{Status: 503, Body: "private-response"}, nil
	})
	input := strings.Replace(outgoingInput, `"bodyMode":"fields","bodyFields":["name"]`, `"bodyMode":"raw","rawBody":"private-body {{context.id}}","headerEntries":[{"key":{"literal":"X-Workflow-Region"},"value":{"literal":"private-header"}}]`, 1)
	call := func(method, suffix, data string, status int) string {
		t.Helper()
		code, body, err := h.execute(t, method, outgoingPath+suffix, data, "")
		if code != status || err != nil || strings.Contains(body, "private-") {
			t.Fatal("unexpected status or unredacted response", method, code, err)
		}
		return body
	}
	var saved struct{ ID string }
	if json.Unmarshal([]byte(call("POST", "", input, 201)), &saved) != nil {
		t.Fatal("invalid response")
	}
	path := "/" + saved.ID
	var sealed []byte
	if err := f.pool.QueryRow(ctx, "SELECT sealed FROM "+outgoingRules+" WHERE id=$1", saved.ID).Scan(&sealed); err != nil || len(sealed) == 0 || bytes.Contains(sealed, []byte("private-")) {
		t.Fatal("request values were not encrypted", err)
	}
	if !strings.Contains(call("GET", "?search=notify&offset=0&limit=50", "", 200), saved.ID) {
		t.Fatal("rule missing from directory")
	}
	if strings.Contains(call("GET", "?search=other", "", 200), saved.ID) {
		t.Fatal("search did not filter")
	}
	detail := call("GET", path, "", 200)
	for _, field := range []string{`"keepURL":true`, `"keepBody":true`, `"keepHeaders":true`} {
		if !strings.Contains(detail, field) {
			t.Fatal("missing setting", field)
		}
	}
	create := func() records.Row {
		t.Helper()
		row, err := f.Create(ctx, f.admin, "Note", records.Change{Values: map[string]any{"name": "Order"}})
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	claim := func() (jobs.Job, error) { return f.queue.Claim(ctx, []string{integrations.OutgoingKind}, time.Minute) }
	create()
	call("PATCH", path, `{"revision":1,"active":false}`, 200)
	create()
	call("PATCH", path, `{"revision":2,"active":true}`, 200)
	drain := func(done bool) {
		t.Helper()
		job, err := claim()
		if err != nil {
			t.Fatal(err)
		}
		step, err := f.RunOutgoing(ctx, job)
		if err != nil || step.Done != done {
			t.Fatal("delivery status", step.Done, err)
		}
		if step.Committed {
			return
		}
		if err := f.queue.Finish(ctx, job, step); err != nil {
			t.Fatal(err)
		}
	}
	if !strings.Contains(call("GET", path+"/history", "", 200), `"state":"canceled"`) {
		t.Fatal("disabled rule retained its backlog")
	}
	if _, err := claim(); !errors.Is(err, jobs.ErrEmpty) || calls != 0 {
		t.Fatal("disabled rule delivered a request", err)
	}
	edit := `{"revision":3,"label":"Renamed","active":true,"object":"Note","scope":"record","trigger":{"events":["create"]},
 "http":{"origin":"https://receiver.example.test","method":"POST"},"keepURL":true,"keepBody":true,"keepHeaders":true}`
	if _, _, err := h.execute(t, "PUT", outgoingPath+path, strings.Replace(edit, `"keepURL":true`, `"keepURL":false`, 1), ""); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("allowed redirect with saved material", err)
	}
	call("PUT", path, edit, 200)
	if !strings.Contains(call("GET", path, "", 200), "Renamed") {
		t.Fatal("edit not saved")
	}
	removed := create()
	if err := f.Delete(ctx, f.admin, "Note", removed.ID, removed.Version); err != nil {
		t.Fatal(err)
	}
	drain(true)
	if calls != 0 {
		t.Fatal("sent a raw body after the record left the active set")
	}
	create()
	drain(false)
	if calls != 1 || !strings.Contains(call("GET", path+"/history", "", 200), `"status":503`) {
		t.Fatal("missing failure history")
	}
	if _, _, err := h.execute(t, "DELETE", outgoingPath+path, `{"revision":3}`, ""); !errors.Is(err, records.ErrConflict) {
		t.Fatal("stale delete", err)
	}
	call("DELETE", path, `{"revision":4}`, 204)
	if strings.Contains(call("GET", "", "", 200), saved.ID) {
		t.Fatal("deleted rule still listed")
	}
}

func TestOutgoingRechecksPublisher(t *testing.T) {
	ctx := t.Context()
	r, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	editor := discussionMember(t, r, admin, "sender@example.com")
	role := fCreate(t, r, admin, "Role", map[string]any{"name": "Sender", "key": "sender", "users": []any{map[string]any{"id": editor.SubjectID}}})
	grant := records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}
	if err := r.publishACL(ctx, admin, "Note", grant); err != nil {
		t.Fatal(err)
	}
	queue, err := r.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f := &workflowFixture{t, r.RecordRepository, pool, admin, queue}
	calls := 0
	h := outgoingServer(t, f, func(context.Context, string, workflows.HTTPPayload) (workflows.HTTPResponse, error) {
		calls++
		return workflows.HTTPResponse{Status: 204}, nil
	})
	h.actor.KeyID = records.NewID()
	if _, _, err := h.execute(t, "GET", outgoingPath, "", ""); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("an API key reached webhook settings", err)
	}
	h.actor = editor
	if _, _, err := h.execute(t, "GET", outgoingPath, "", ""); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("no view grant", err)
	}
	const readOnly = `{"sender":{"read":{}}}`
	const edit = `{"sender":{"read":{},"update":{}}}`
	r.publishAdminPolicy(t, "outgoing", edit)
	for _, input := range []string{
		strings.Replace(outgoingInput, "receiver.example.test", "elsewhere.example.test", 1),
		strings.Replace(outgoingInput, `"method"`, `"batchSize":0,"method"`, 1),
		strings.Replace(outgoingInput, `"method"`, `"batchSize":201,"method"`, 1),
		strings.Replace(outgoingInput, `"method"`, `"batchSize":2.5,"method"`, 1),
		strings.Replace(outgoingInput, `"bodyMode":"fields","bodyFields":["name"]`, `"bodyMode":"raw","rawBody":"text","batchSize":10`, 1),
		strings.Replace(outgoingInput, "/private-path", "/private-path?query", 1),
		strings.Replace(outgoingInput, `"bodyMode"`, `"headerEntries":[{"key":{"literal":"Authorization"},"value":{"literal":"disabled"}}],"bodyMode"`, 1),
		strings.Replace(outgoingInput, `"events"`, `"Events"`, 1),
		strings.Replace(outgoingInput, `"events":["create"]`, `"events":[]`, 1),
	} {
		if _, _, err := h.execute(t, "POST", outgoingPath, input, ""); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("unsupported settings", err)
		}
	}
	status, body, err := h.execute(t, "POST", outgoingPath, outgoingInput, "")
	var saved struct{ ID string }
	if status != 201 || err != nil || json.Unmarshal([]byte(body), &saved) != nil {
		t.Fatal(status, err)
	}
	path := outgoingPath + "/" + saved.ID
	send := func(revoke func()) {
		t.Helper()
		fCreate(t, r, admin, "Note", map[string]any{"name": "Order"})
		job, err := queue.Claim(ctx, []string{integrations.OutgoingKind}, time.Minute)
		if err != nil || job.SubjectID != editor.SubjectID {
			t.Fatal("wrong execution identity", err)
		}
		revoke()
		step, err := f.RunOutgoing(ctx, job)
		if err != nil || !step.Done {
			t.Fatal(err)
		}
		if err := queue.Finish(ctx, job, step); err != nil {
			t.Fatal(err)
		}
	}
	send(func() { r.publishAdminPolicy(t, "outgoing", readOnly) })
	if calls != 0 {
		t.Fatal("delivered after losing edit access")
	}
	if status, body, err := h.execute(t, "GET", outgoingPath, "", ""); status != 200 || err != nil || strings.Contains(body, "origins") {
		t.Fatal("reader directory", status, err)
	}
	if status, body, err := h.execute(t, "GET", path+"/history", "", ""); status != 200 || err != nil || !strings.Contains(body, "skipped") {
		t.Fatal("reader history", status, err)
	}
	for _, req := range []struct{ method, path, body string }{
		{"POST", outgoingPath, outgoingInput}, {"GET", path, ""}, {"PATCH", path, `{"revision":1,"active":false}`}, {"DELETE", path, `{"revision":1}`},
		{"PATCH", path, `{"revision":1,"active":true,"recover":"primary"}`},
		{"POST", outgoingPath + "/preview", outgoingInput}, {"POST", outgoingPath + "/test", outgoingInput},
	} {
		if _, _, err := h.execute(t, req.method, req.path, req.body, ""); !errors.Is(err, records.ErrForbidden) {
			t.Fatal("reader changed a rule", req.method, err)
		}
	}
	r.publishAdminPolicy(t, "outgoing", edit)
	send(func() {
		if err := r.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: []records.RoleGrant{}}); err != nil {
			t.Fatal(err)
		}
	})
	if calls != 0 {
		t.Fatal("delivered after losing read access")
	}
	if err := r.publishACL(ctx, admin, "Note", grant); err != nil {
		t.Fatal(err)
	}
	send(func() {})
	if calls != 1 {
		t.Fatal("delegated publisher did not deliver")
	}
}

func TestOutgoingRuleUpgradeAndRollback(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := recordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	db := &Service{sessionPool: pool}
	// A preceding installation has neither standalone rules nor HTTP quotas.
	// Reconciliation creates both once, without replacing lost tables.
	if _, err := pool.Exec(ctx, `ALTER TABLE `+recordInbox+` DROP COLUMN webhook_id, ALTER COLUMN record_id SET NOT NULL,
    ADD CONSTRAINT inbox_check CHECK(category IN ('favorite','task_assignment','task_reminder','task_digest') OR comment_id IS NOT NULL);
 ALTER TABLE `+workflowActions+` DROP COLUMN outgoing_id,ALTER COLUMN process SET NOT NULL;
 DROP TABLE `+outgoingVersions+`,`+outgoingRules+`,`+httpQuotas+`,`+outgoingLaunches+`;
 ALTER TABLE `+accountRegistration+` DROP COLUMN outgoing_action_store;
 ALTER TABLE `+accountRegistration+` DROP COLUMN outgoing_versions_store,DROP COLUMN outgoing_store,DROP COLUMN http_quota_store`); err != nil {
		t.Fatal(err)
	}
	if err := db.VerifyCatalog(ctx, repo.snapshot()); !errors.Is(err, publication.ErrMigrationRequired) {
		t.Fatal("upgrade not detected", err)
	}
	if err := db.PublishCatalog(ctx, repo.snapshot(), false); err != nil {
		t.Fatal(err)
	}
	f := &workflowFixture{t, repo, pool, admin, nil}
	h := outgoingServer(t, f, func(context.Context, string, workflows.HTTPPayload) (workflows.HTTPResponse, error) {
		t.Fatal("unexpected request")
		return workflows.HTTPResponse{}, nil
	})
	if code, _, err := h.execute(t, "POST", outgoingPath, outgoingInput, ""); err != nil || code != 201 {
		t.Fatal(code, err)
	}
	if err := db.PublishCatalog(ctx, repo.snapshot(), false); err != nil {
		t.Fatal(err)
	}
	if err := db.VerifyCatalog(ctx, repo.snapshot()); err != nil {
		t.Fatal(err)
	}
	// The queue is deliberately absent, so the record cannot commit.
	if _, err := repo.Create(ctx, admin, "Note", records.Change{Values: map[string]any{"name": "uncommitted"}}); err == nil {
		t.Fatal("saved without enqueueing")
	}
	if rows, err := repo.List(ctx, admin, "Note", records.ListOptions{Limit: 10}); err != nil || len(rows) != 0 {
		t.Fatal("record survived failed enqueue", err)
	}
	if _, err := pool.Exec(ctx, `ALTER TABLE `+recordInbox+` DROP CONSTRAINT inbox_webhook_id_fkey;
 ALTER TABLE `+workflowActions+` DROP CONSTRAINT workflow_actions_outgoing_id_fkey; DROP TABLE `+outgoingVersions+`,`+outgoingRules); err != nil {
		t.Fatal(err)
	}
	if err := db.PublishCatalog(ctx, repo.snapshot(), false); err == nil {
		t.Fatal("replaced missing rules")
	}
}

func twoDestinations() string {
	return strings.Replace(outgoingInput, `"http"`, `"additional":{"active":true,"origin":"https://receiver.example.test","url":{"literal":"/extra"}},"http"`, 1)
}

func (s *outgoingScenario) claimDelivery() jobs.Job {
	s.Helper()
	job, err := s.queue.Claim(s.Context(), []string{integrations.OutgoingKind}, time.Minute)
	if err != nil || strings.Contains(string(job.Payload), "private") || strings.Contains(string(job.Payload), "/extra") {
		s.Fatal("claim", err)
	}
	return job
}

func (s *outgoingScenario) finishDelivery(job jobs.Job) {
	s.Helper()
	step, err := s.RunOutgoing(s.Context(), job)
	if err != nil || !step.Done {
		s.Fatal("delivery", err)
	}
	if err := s.queue.Finish(s.Context(), job, step); err != nil {
		s.Fatal(err)
	}
}

func (s *outgoingScenario) expectRecipients(want ...string) {
	s.Helper()
	s.receive(len(want))
	var sent []string
	for _, p := range s.got {
		var row workflows.HTTPRecord
		if err := json.Unmarshal(p.Body, &row); err != nil {
			s.Fatal(err)
		}
		sent = append(sent, strings.TrimPrefix(p.URL, "https://receiver.example.test/")+" "+row.Data["name"].(string))
	}
	if !slices.Equal(sent, want) {
		s.Fatal("wrong deliveries", sent)
	}
}

func TestOutgoingDestinationQueues(t *testing.T) {
	s := watchOutgoing(workflowDB(t))
	s.createRule(twoDestinations())
	for _, name := range []string{"first", "second"} {
		fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": name})
	}
	slow := s.claimDelivery()
	if !strings.Contains(string(slow.Payload), "primary") {
		t.Fatal("expected the primary request first")
	}
	s.expectRecipients("extra first", "extra second")
	s.finishDelivery(slow)
	s.expectRecipients("private-path second")
}

func (s *outgoingScenario) renameRule(rule integrations.OutgoingRule) integrations.OutgoingRule {
	s.Helper()
	rule.Label = "Renamed"
	updated, err := s.SaveOutgoing(s.Context(), s.admin, rule.ID, rule.Revision, rule.RuleSettings)
	if err != nil || updated.Label != rule.Label || updated.Revision != rule.Revision+1 {
		s.Fatal("rename failed", err)
	}
	return updated
}

func TestOutgoingRenamePreservesBothProbesAndBacklogs(t *testing.T) {
	s := pacedRequests(t)
	rule := s.createRule(twoDestinations())
	s.reply = func(a httpAttempt) (workflows.HTTPResponse, error) {
		return workflows.HTTPResponse{Status: 503}, nil
	}
	for _, name := range []string{"first", "second"} {
		fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": name})
	}
	s.drainReady()
	s.renameRule(rule)
	s.reply = nil
	s.advance(10 * time.Second)
	if len(s.attempts) != 4 {
		t.Fatal("lost sleeping probe", s.attempts)
	}
	for _, before := range s.attempts[:2] {
		if !slices.ContainsFunc(s.attempts[2:], func(after httpAttempt) bool {
			return after.id == before.id && after.address == before.address && *after.retry == 1
		}) {
			t.Fatal("probe identity changed", s.attempts)
		}
	}
	s.advance(time.Second)
	if len(s.attempts) != 6 || s.attempts[4].address == s.attempts[5].address {
		t.Fatal("lost queued requests", s.attempts)
	}
}

func TestOutgoingAddressSwitches(t *testing.T) {
	ctx := t.Context()
	s := watchOutgoing(workflowDB(t))
	// An unchanged JSON filter round-trips through PostgreSQL and the
	// browser with different object key order and whitespace.
	rule := s.createRule(strings.Replace(twoDestinations(), `"events":["create"]`, `"events":["create"],"filter":{"field":"name","op":"ne","value":"Ignore"}`, 1))
	if rule.Additional == nil || !rule.Additional.KeepURL {
		t.Fatal("missing additional recipient")
	}
	toggle := func(primary, additional bool) {
		t.Helper()
		rule.PrimaryDisabled = !primary
		rule.Additional.Active = additional
		update, err := json.Marshal(struct {
			Revision int64 `json:"revision"`
			integrations.RuleSettings
		}{rule.Revision, rule.RuleSettings})
		if err != nil {
			t.Fatal(err)
		}
		code, body, err := s.server.execute(t, "PUT", outgoingPath+"/"+rule.ID, string(update), "")
		rule = integrations.OutgoingRule{}
		if err != nil || code != 200 || json.Unmarshal([]byte(body), &rule) != nil || rule.Additional == nil {
			t.Fatal("switch", code, err)
		}
		if rule.PrimaryDisabled == primary || rule.Additional.Active != additional || !rule.Additional.KeepURL {
			t.Fatal("address state", err)
		}
		page, err := s.ListOutgoing(ctx, s.admin, "", 10, 0)
		if err != nil || len(page.Items) != 1 || page.Items[0].PrimaryDisabled == primary || page.Items[0].AdditionalActive == nil || *page.Items[0].AdditionalActive != additional {
			t.Fatal("address summary", err)
		}
	}
	create := func(name string) {
		t.Helper()
		fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": name})
	}
	create("first")
	held := s.claimDelivery()
	create("second")
	toggle(false, true)
	create("third")
	toggle(true, true)
	s.finishDelivery(held)
	if len(s.got) != 0 {
		t.Fatal("a claimed request survived disabling its recipient")
	}
	s.expectRecipients("extra first", "extra second", "extra third")
	create("fourth")
	toggle(true, false)
	create("fifth")
	toggle(true, true)
	create("sixth")
	s.expectRecipients("private-path fourth", "private-path fifth", "private-path sixth", "extra sixth")
	history, err := s.OutgoingHistory(ctx, s.admin, rule.ID)
	if err != nil || len(history) != 10 {
		t.Fatal("disabled address queued deliveries", len(history), err)
	}
}

func TestOutgoingHistoryPerDestination(t *testing.T) {
	ctx := t.Context()
	s := watchOutgoing(workflowDB(t))
	rule := s.createRule(twoDestinations())
	for i := range 52 {
		if i == 1 {
			rule.Additional.Active = false
			if _, err := s.SaveOutgoing(ctx, s.admin, rule.ID, rule.Revision, rule.RuleSettings); err != nil {
				t.Fatal(err)
			}
		}
		fCreate(t, s.RecordRepository, s.admin, "Note", map[string]any{"name": "Order"})
	}
	history, err := s.OutgoingHistory(ctx, s.admin, rule.ID)
	if err != nil || len(history) != 51 || history[50].Destination != "additional" || history[50].State != "canceled" {
		t.Fatal("a busy primary recipient crowded the second out of history", len(history), err)
	}
}

func TestOutgoingAdditionalPrivateSettings(t *testing.T) {
	f := workflowDB(t)
	h := outgoingServer(t, f, func(context.Context, string, workflows.HTTPPayload) (workflows.HTTPResponse, error) {
		t.Fatal("unexpected request")
		return workflows.HTTPResponse{}, nil
	})
	private := strings.Replace(outgoingInput, `"bodyMode":"fields","bodyFields":["name"]`, `"bodyMode":"raw","rawBody":"private-body","headerEntries":[{"key":{"literal":"X-Workflow-Region"},"value":{"literal":"private-header"}}]`, 1)
	const address = `"active":false,"origin":"https://receiver.example.test","url":{"literal":"/private-secondary"}`
	create := func(additional string) string {
		return strings.Replace(private, `"http"`, `"additional":{`+additional+`},"http"`, 1)
	}
	for _, invalid := range []string{
		strings.TrimPrefix(address, `"active":false,`),
		strings.Replace(address, "receiver.example.test", "elsewhere.example.test", 1),
		strings.Replace(address, "/private-secondary", "/private-secondary?query", 1),
	} {
		if _, _, err := h.execute(t, "POST", outgoingPath, create(invalid), ""); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("invalid additional settings accepted", err)
		}
	}
	keep := `{"revision":1,"label":"Notify","active":true,"object":"Note","scope":"record","trigger":{"events":["create"]},"http":{"origin":"https://receiver.example.test","method":"POST"},"keepBody":true,"keepHeaders":true,"keepURL":true,"additional":{`
	for _, input := range []string{private, create(address)} {
		var rule integrations.OutgoingRule
		code, body, err := h.execute(t, "POST", outgoingPath, input, "")
		if code != 201 || err != nil || strings.Contains(body, "private-") || json.Unmarshal([]byte(body), &rule) != nil || !rule.KeepHeaders || !rule.KeepBody {
			t.Fatal("save", code, err)
		}
		path := outgoingPath + "/" + rule.ID
		if _, _, err := h.execute(t, "PUT", path, keep+address+"}}", ""); !errors.Is(err, records.ErrInvalid) {
			t.Fatal("reused private headers or body for a new recipient", err)
		}
		if rule.Additional != nil {
			if _, _, err := h.execute(t, "PUT", path, keep+`"active":true,"origin":"https://elsewhere.example.test","keepURL":true}}`, ""); !errors.Is(err, records.ErrInvalid) {
				t.Fatal("reused private URL with new origin", err)
			}
			code, body, err = h.execute(t, "PUT", path, keep+`"active":true,"origin":"https://receiver.example.test","keepURL":true}}`, "")
			if code != 200 || err != nil || strings.Contains(body, "private-") {
				t.Fatal("toggle", code, err)
			}
		}
	}
}
