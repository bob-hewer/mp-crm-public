package web

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/jobs/bulk"
	"mpcrm/internal/core/records"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestJobRoutesRequireBrowserSessionAndOrigin(t *testing.T) {
	h := NewRouter(origin, Providers{Sessions: new(testIAM)})
	for _, path := range []string{"/admin/jobs/groups", "/admin/jobs/queues", "/admin/jobs/statistics", "/admin/jobs/runs", "/admin/jobs/schedules", "/jobs/6cd5539d-f28a-4268-8830-705010da875b/result"} {
		if got := call(h, "GET", path, "").Code; got != 401 {
			t.Errorf("anonymous GET %s returned %d", path, got)
		}
	}
	for _, path := range []string{"/jobs/imports", "/jobs/exports", "/admin/jobs/groups/bulk/queues", "/admin/jobs/schedules"} {
		if got := call(h, "POST", path, `{}`).Code; got != 403 {
			t.Errorf("POST with no origin %s returned %d", path, got)
		}
	}
	if got := call(h, "POST", "/jobs/enqueue", `{}`, "Origin", origin).Code; got != 404 {
		t.Errorf("unexpected generic enqueue route %d", got)
	}
}

const webJobID = "6cd5539d-f28a-4268-8830-705010da875b"
const scheduleID = "996e0422-695e-4d60-9908-829ee7ee91af"

type ownedListQuery struct {
	subject, schedule string
	limit, offset     int
}

type jobFixture struct {
	ownedQuery ownedListQuery
	ownedRuns  []jobs.Job
	jobs.Administration
	read, update, revoked, authorized, allowedResult bool
	settingsAction, savedQueueGroup, subjectChecked  string
	request                                          jobs.Request
	run                                              jobs.Job
	schedule                                         jobs.Schedule
	onScheduleValidation                             func()
	group                                            jobs.GroupSettings
	filter                                           jobs.Filter
	after                                            int64
}

func (f *jobFixture) WithSettingsAccess(_ context.Context, p access.Principal, action string, fn func(jobs.Administration) error) error {
	f.settingsAction = action
	if p.SubjectID != "account" || f.revoked {
		return access.ErrForbidden
	}
	return fn(f)
}
func (f *jobFixture) Enqueue(_ context.Context, r jobs.Request) (jobs.Job, error) {
	f.request = r
	f.run.Group = r.Group
	f.run.Kind = r.Kind
	return f.run, nil
}
func (f *jobFixture) ListOwnedBulkJobs(_ context.Context, subject, schedule string, limit, offset int) ([]jobs.Job, error) {
	f.ownedQuery = ownedListQuery{subject, schedule, limit, offset}
	return f.ownedRuns, nil
}
func (f *jobFixture) GetOwnedJob(_ context.Context, id, owner string) (jobs.Job, error) {
	f.subjectChecked = owner
	if f.run.ID != id || owner != f.run.SubjectID {
		return jobs.Job{}, jobs.ErrNotFound
	}
	return f.run, nil
}
func (f *jobFixture) CancelOwnedJob(ctx context.Context, id, owner string) (jobs.Job, error) {
	job, err := f.GetOwnedJob(ctx, id, owner)
	if err != nil {
		return jobs.Job{}, err
	}
	job.State = "canceled"
	return job, nil
}
func TestBrowserCancelsOnlyOwnedRun(t *testing.T) {
	f, send := jobsBrowser(t)
	f.run.Kind = bulk.ImportKind
	f.run.Group = bulk.Group
	path := "/jobs/" + webJobID
	if w := send("DELETE", path, ""); w.Code != 200 || !strings.Contains(w.Body.String(), `"state":"canceled"`) || f.subjectChecked != "account" {
		t.Fatal(w.Code, w.Body.String())
	}
	if w := send("DELETE", path, "{}"); w.Code != 400 {
		t.Fatal(w.Code)
	}
	f.run.SubjectID = "other"
	if w := send("DELETE", path, ""); w.Code != 404 {
		t.Fatal(w.Code)
	}
}
func (f *jobFixture) JobResult(_ context.Context, id, owner string, after int64, limit int) ([]jobs.ResultPage, error) {
	if f.run.ID != id || owner != f.run.SubjectID || limit != 1 {
		return nil, jobs.ErrInvalid
	}
	if f.run.State != "succeeded" {
		return nil, jobs.ErrConflict
	}
	f.after = after
	if after > 0 {
		return nil, nil
	}
	return []jobs.ResultPage{{Number: 1, Data: json.RawMessage(`{"secret":"internal raw manifest"}`)}}, nil
}
func (f *jobFixture) Authorize(_ context.Context, p access.Principal, kind string, raw json.RawMessage) error {
	if !f.authorized || p.SubjectID != "account" {
		return records.ErrForbidden
	}
	return bulk.ValidateRequest(kind, raw)
}
func (f *jobFixture) SubmitStream(_ context.Context, p access.Principal, object string, batch int, key string, input io.Reader) (jobs.Job, error) {
	if !f.authorized {
		return jobs.Job{}, records.ErrForbidden
	}
	f.subjectChecked = p.SubjectID
	f.request = jobs.Request{Kind: "ndjson:" + object, SubjectID: p.SubjectID, DedupKey: key}
	_, err := io.Copy(io.Discard, input)
	return f.run, err
}
func (f *jobFixture) Result(_ context.Context, p access.Principal, raw json.RawMessage) ([]records.Row, error) {
	if !f.allowedResult || p.SubjectID != "account" {
		return nil, records.ErrForbidden
	}
	if !strings.Contains(string(raw), "manifest") {
		return nil, errors.New("not a result page")
	}
	return []records.Row{{ID: webJobID, Version: 2, Values: map[string]any{"name": "visible value"}}}, nil
}
func (f *jobFixture) Groups(context.Context) ([]jobs.Group, error) {
	return []jobs.Group{{GroupSettings: f.group, Queues: 2}}, nil
}
func (f *jobFixture) SetGroup(_ context.Context, g jobs.GroupSettings) error { f.group = g; return nil }
func (f *jobFixture) AddQueue(_ context.Context, g string) (jobs.Queue, error) {
	f.savedQueueGroup = g
	return jobs.Queue{ID: webJobID, Group: g}, nil
}
func (f *jobFixture) Queues(context.Context) ([]jobs.Queue, error) {
	return []jobs.Queue{{ID: webJobID, Group: "bulk"}}, nil
}
func (f *jobFixture) Statistics(context.Context) ([]jobs.Stats, error) {
	return []jobs.Stats{{Group: "bulk", Queued: 8}}, nil
}
func (f *jobFixture) ListJobs(_ context.Context, q jobs.Filter) ([]jobs.Job, error) {
	f.filter = q
	return []jobs.Job{f.run}, nil
}
func (f *jobFixture) Schedules(context.Context) ([]jobs.Schedule, error) {
	return []jobs.Schedule{f.schedule}, nil
}
func (f *jobFixture) LockOwnedExportSchedule(_ context.Context, id string) (jobs.Schedule, error) {
	if f.schedule.ID != id || f.schedule.SubjectID != "account" || f.schedule.Group != bulk.Group || f.schedule.Kind != bulk.ExportKind {
		return jobs.Schedule{}, jobs.ErrNotFound
	}
	return f.schedule, nil
}
func (f *jobFixture) SaveSchedule(_ context.Context, s jobs.Schedule) (jobs.Schedule, error) {
	s.ID = scheduleID
	f.schedule = s
	return s, nil
}
func (f *jobFixture) DeleteSchedule(_ context.Context, id string) error {
	if id != f.schedule.ID {
		return jobs.ErrNotFound
	}
	f.schedule = jobs.Schedule{}
	return nil
}

func jobsBrowser(t *testing.T) (*jobFixture, func(string, string, string, ...string) *httptest.ResponseRecorder) {
	t.Helper()
	f := &jobFixture{read: true, update: true, authorized: true, allowedResult: true, run: jobs.Job{ID: webJobID, Group: bulk.Group, Kind: bulk.ExportKind, SubjectID: "account", State: "succeeded", Payload: json.RawMessage(`{"input":"secret payload"}`), Checkpoint: json.RawMessage(`{"last":"secret checkpoint"}`), Token: "secret lease"}}
	h := NewRouter(origin, Providers{Sessions: new(testIAM), CanAccessResource: func(_ context.Context, p access.Principal, namespace, resource, action string) (bool, error) {
		if p.SubjectID != "account" || namespace != "admin" || resource != "jobs" {
			t.Fatal("wrong ACL resource", p, namespace, resource)
		}
		if action == "read" {
			return f.read, nil
		}
		if action == "update" {
			return f.update, nil
		}
		return false, jobs.ErrInvalid
	}, Jobs: JobServices{Repository: f, Bulk: f, ValidateSchedule: func(_ context.Context, subject, group, kind string, payload json.RawMessage) error {
		if subject == "account" && group == bulk.Group && kind == bulk.ExportKind {
			if f.onScheduleValidation != nil {
				f.onScheduleValidation()
			}
			return f.Authorize(context.Background(), access.Principal{SubjectID: subject}, kind, payload)
		}
		if subject != "account" || group != "test" || kind != "report" {
			return jobs.ErrInvalid
		}
		return nil
	}}})
	headers := []string{"Cookie", h.cookie(sessionCookie, "signed-in").String(), "Origin", origin, "X-CSRF-Token", "session-csrf", "Content-Type", "application/json"}
	return f, func(method, path, data string, extra ...string) *httptest.ResponseRecorder {
		return call(h, method, path, data, append(append([]string{}, headers...), extra...)...)
	}
}
func TestJobAdministrationUsesCurrentGrantAndHidesInternalData(t *testing.T) {
	f, send := jobsBrowser(t)
	for _, path := range []string{"groups", "queues", "statistics", "runs", "schedules"} {
		w := send("GET", "/admin/jobs/"+path, "")
		if w.Code != 200 || strings.Contains(w.Body.String(), "secret") || f.settingsAction != "read" {
			t.Fatal(path, w.Code, w.Body.String())
		}
	}
	w := send("GET", "/admin/jobs/runs?group=bulk&state=running&limit=3&offset=2", "")
	if w.Code != 200 || f.filter != (jobs.Filter{Group: "bulk", State: "running", Limit: 3, Offset: 2}) || strings.Contains(w.Body.String(), "canCancel") {
		t.Fatal(w.Code, f.filter)
	}
	f.run.State, f.run.CanCancel = "running", true
	if w := send("GET", "/admin/jobs/runs", ""); w.Code != 200 || !strings.Contains(w.Body.String(), `"canCancel":true`) || strings.Contains(w.Body.String(), "subjectId") {
		t.Fatal("cancellation projection", w.Code, w.Body.String())
	}
	for _, query := range []string{"?limit=101", "?limit=4294967297", "?offset=4294967296", "?group=bulk&group=storage", "?payload=true", "?state=unknown"} {
		if got := send("GET", "/admin/jobs/runs"+query, "").Code; got != 400 {
			t.Fatal(query, got)
		}
	}
	f.update = false
	w = send("POST", "/admin/jobs/groups/bulk/queues", "")
	if w.Code != 403 || f.savedQueueGroup != "" {
		t.Fatal(w.Code)
	}
	f.update = true
	f.revoked = true
	if got := send("POST", "/admin/jobs/groups/bulk/queues", "").Code; got != 403 || f.savedQueueGroup != "" {
		t.Fatal("stale grant admitted update", got)
	}
	f.revoked = false
	w = send("POST", "/admin/jobs/groups/bulk/queues", "")
	if w.Code != 201 || f.savedQueueGroup != "bulk" || f.settingsAction != "update" {
		t.Fatal(w.Code, f.savedQueueGroup)
	}
	for _, cron := range []string{"0 2 * * *", ""} {
		b, _ := json.Marshal(map[string]any{"cron": cron, "timezone": "UTC", "enabled": true})
		if got := send("PUT", "/admin/jobs/groups/bulk", string(b)).Code; got != 204 || f.group.ID != "bulk" || f.group.Cron != cron || !f.group.Enabled {
			t.Fatal(got, f.group)
		}
	}
}
func TestJobSummariesIncludeOnlySafeFailureCodes(t *testing.T) {
	f, send := jobsBrowser(t)
	f.run.LastError = "database password disclosed by a provider"
	for _, p := range []string{"/admin/jobs/runs", "/jobs/" + webJobID} {
		w := send("GET", p, "")
		if w.Code != 200 || strings.Contains(w.Body.String(), "password") || strings.Contains(w.Body.String(), "lastError") {
			t.Fatal("raw diagnostic exposed", p, w.Code, w.Body.String())
		}
	}
	f.run.LastError = "permanent_failure"
	for _, p := range []string{"/admin/jobs/runs", "/jobs/" + webJobID} {
		if w := send("GET", p, ""); w.Code != 200 || !strings.Contains(w.Body.String(), `"lastError":"permanent_failure"`) {
			t.Fatal("missing failure class", p, w.Body.String())
		}
	}
}
func TestJobSchedulesBindOwnerAndAcceptOnlyRegisteredConsumer(t *testing.T) {
	f, send := jobsBrowser(t)
	const path = "/admin/jobs/schedules"
	const body = `{"group":"test","kind":"report","cron":"0 2 * * *","enabled":true,"payload":{"filter":"secret schedule"}}`
	for _, bad := range []string{strings.Replace(body, "report", "storage_maintenance", 1), strings.Replace(body, `"group":"test"`, `"SubjectID":"another","group":"test"`, 1), strings.Replace(body, `"enabled":true`, `"enabled":false,"enabled":true`, 1)} {
		w := send("POST", path, bad)
		if w.Code != 400 || f.schedule.ID != "" {
			t.Fatal(w.Code, f.schedule.ID)
		}
	}
	for _, tt := range []struct {
		method, path string
		status       int
	}{{"POST", path, 201}, {"PUT", path + "/" + scheduleID, 200}, {"GET", path, 200}} {
		data := body
		if tt.method == "GET" {
			data = ""
		}
		w := send(tt.method, tt.path, data)
		if w.Code != tt.status || strings.Contains(w.Body.String(), "secret") || f.schedule.SubjectID != "account" {
			t.Fatal(tt, w.Code, w.Body.String())
		}
	}
	if w := send("DELETE", path+"/"+scheduleID, ""); w.Code != 204 || f.schedule.ID != "" {
		t.Fatal(w.Code)
	}
}
func TestChangeOwnScheduleTimePreservesPrivateSelection(t *testing.T) {
	f, send := jobsBrowser(t)
	const path = "/admin/jobs/schedules/" + scheduleID
	const timing = `{"cron":"0 9 * * *","enabled":false}`
	const input = `{"object":"Album","batchSize":17,"ids":["` + webJobID + `"]}`
	f.schedule = jobs.Schedule{ID: scheduleID, SubjectID: "account", Kind: bulk.ExportKind, Group: bulk.Group,
		Cron: "0 2 * * *", Timezone: "Europe/Moscow", Enabled: true, Payload: json.RawMessage(input)}
	for _, invalid := range []string{`{"cron":"0 9 * * *"}`, `{"cron":"0 9 * * *","enabled":true,"payload":{}}`} {
		if w := send("PATCH", path, invalid); w.Code != 400 {
			t.Fatal("invalid schedule update", w.Code)
		}
	}
	f.authorized = false
	if w := send("PATCH", path, timing); w.Code != 403 || !f.schedule.Enabled {
		t.Fatal("missing record grant", w.Code)
	}
	f.authorized = true
	f.onScheduleValidation = func() { f.schedule.Cron = "0 3 * * *" }
	if w := send("PATCH", path, timing); w.Code != 409 || f.schedule.Cron != "0 3 * * *" {
		t.Fatal("concurrent change lost", w.Code)
	}
	f.onScheduleValidation = nil
	if w := send("PATCH", path, timing); w.Code != 200 || strings.Contains(w.Body.String(), "Album") || strings.Contains(w.Body.String(), "payload") ||
		string(f.schedule.Payload) != input || f.schedule.Timezone != "Europe/Moscow" || f.schedule.Enabled || f.schedule.Cron != "0 9 * * *" {
		t.Fatal("partial schedule update", w.Code, w.Body.String())
	}
	f.schedule.SubjectID = "other"
	if w := send("PATCH", path, timing); w.Code != 404 {
		t.Fatal("foreign schedule", w.Code)
	}
}
func TestBulkRoutesBindActorAndReauthorizeResults(t *testing.T) {
	f, send := jobsBrowser(t)
	const docs = `{"object":"Note","rows":[{"values":{"name":"x"}}]}`
	f.authorized = false
	if w := send("POST", "/jobs/imports", docs); w.Code != 403 || f.request.Kind != "" {
		t.Fatal(w.Code)
	}
	f.authorized = true
	if w := send("POST", "/jobs/imports", `{"object":"Note","kind":"storage", "rows":[{"values":{}}]}`); w.Code != 400 {
		t.Fatal(w.Code)
	}
	w := send("POST", "/jobs/imports", docs, "Idempotency-Key", "client-42")
	if w.Code != 202 || f.request.Kind != bulk.ImportKind || f.request.Group != bulk.Group || f.request.SubjectID != "account" || f.request.DedupKey != "client-42" || w.Header().Get("Location") != "/api/web/jobs/"+webJobID || strings.Contains(w.Body.String(), "secret") {
		t.Fatal(w.Code, w.Body.String())
	}
	if w = send("POST", "/jobs/exports", `{"object":"Note"}`); w.Code != 202 || f.request.Kind != bulk.ExportKind {
		t.Fatal(w.Code)
	}
	const job = "/jobs/" + webJobID
	f.run.SubjectID = "other"
	for _, p := range []string{job, job + "/result"} {
		if w = send("GET", p, ""); w.Code != 404 || f.subjectChecked != "account" {
			t.Fatal(w.Code)
		}
	}
	f.run.SubjectID = "account"
	f.run.State = "running"
	if w = send("GET", job+"/result", ""); w.Code != 409 {
		t.Fatal(w.Code)
	}
	f.run.State = "succeeded"
	f.allowedResult = false
	if w = send("GET", job+"/result", ""); w.Code != 403 || strings.Contains(w.Body.String(), "manifest") {
		t.Fatal(w.Code)
	}
	f.allowedResult = true
	w = send("GET", job+"/result", "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), "visible value") || strings.Contains(w.Body.String(), "manifest") {
		t.Fatal(w.Code, w.Body.String())
	}
	if w = send("GET", job+"/result?after=1", ""); w.Code != 200 || f.after != 1 || strings.TrimSpace(w.Body.String()) != `{"number":null,"rows":[]}` {
		t.Fatal(w.Code, w.Body.String())
	}
	f.run.Kind = "maintenance"
	if w = send("GET", job, ""); w.Code != 404 {
		t.Fatal(w.Code)
	}
}

type fillBytes struct{}

func (fillBytes) Read(b []byte) (int, error) { clear(b); return len(b), nil }

type rejectBodyRead struct{ t *testing.T }

func (r rejectBodyRead) Read([]byte) (int, error) {
	r.t.Error("consumed unauthorized input")
	return 0, io.EOF
}
func TestStreamedImportsEnforceSizeAndAccessBeforeBody(t *testing.T) {
	f := &jobFixture{authorized: true, run: jobs.Job{ID: webJobID}}
	h := NewRouter(origin, Providers{Sessions: new(testIAM), Jobs: JobServices{Repository: f, Bulk: f}})
	request := func(path string, data io.Reader, len int64) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, path, data)
		req.ContentLength = len
		req.Header.Set("Origin", origin)
		req.Header.Set("Cookie", h.cookie(sessionCookie, "signed-in").String())
		req.Header.Set("Content-Type", "application/x-ndjson")
		req.Header.Set("X-CSRF-Token", "session-csrf")
		req.Header.Set("Idempotency-Key", "bulk-request")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		return w
	}
	const target = "/jobs/imports?object=Note&batchSize=2"
	w := request(target, strings.NewReader("{\"values\":{}}\n"), -1)
	if w.Code != 202 || f.request.Kind != "ndjson:Note" || f.request.DedupKey != "bulk-request" || f.subjectChecked != "account" {
		t.Fatal(w.Code, w.Body.String(), f.request)
	}
	f.authorized = false
	if w = request(target, rejectBodyRead{t}, -1); w.Code != 403 {
		t.Fatal(w.Code)
	}
	f.authorized = true
	if w = request(target, io.LimitReader(fillBytes{}, (100<<20)+1), -1); w.Code != 413 {
		t.Fatal("unknown-length upload exceeded limit", w.Code)
	}
	if w = request(target, rejectBodyRead{t}, (100<<20)+1); w.Code != 413 {
		t.Fatal("known oversized upload", w.Code)
	}
	for _, p := range []string{"/jobs/imports", "/jobs/imports?object=Note&group=storage", "/jobs/imports?object=Note&batchSize=0", "/jobs/imports?object=Note&batchSize=4294967297", "/jobs/imports?object=Note&object=User"} {
		if w = request(p, rejectBodyRead{t}, -1); w.Code != 400 {
			t.Fatal(p, w.Code)
		}
	}
}

func TestJobSubmissionExposesPollingLocationToTrustedBrowser(t *testing.T) {
	_, send := jobsBrowser(t)
	w := send("POST", "/jobs/exports", `{"object":"Note"}`)
	if w.Code != http.StatusAccepted || w.Header().Get("Access-Control-Allow-Origin") != origin || w.Header().Get("Access-Control-Expose-Headers") != "Location" {
		t.Fatalf("trusted browser cannot read polling URL: %d %v", w.Code, w.Header())
	}
}

func TestImportRejectsUnsupportedRepresentationBeforeParsingItsOptions(t *testing.T) {
	f := &jobFixture{authorized: true}
	h := NewRouter(origin, Providers{Sessions: new(testIAM), Jobs: JobServices{Repository: f, Bulk: f}})
	for _, media := range []string{"text/plain", "application/x-ndjson; malformed"} {
		w := call(h, "POST", "/jobs/imports?object=Note", "", "Cookie", h.cookie(sessionCookie, "signed-in").String(), "Origin", origin, "X-CSRF-Token", "session-csrf", "Content-Type", media)
		if w.Code != http.StatusUnsupportedMediaType || !strings.Contains(w.Body.String(), "unsupported_media_type") || f.request.Kind != "" {
			t.Fatalf("unsupported import representation %q: %d %s", media, w.Code, w.Body.String())
		}
	}
}

func TestJobSettingsDoNotSilentlyIgnoreIdempotencyKey(t *testing.T) {
	f, send := jobsBrowser(t)
	w := send("POST", "/admin/jobs/groups/bulk/queues", "", "Idempotency-Key", "only-once")
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "invalid_job") || f.savedQueueGroup != "" {
		t.Fatalf("unsupported deduplication key created queue: %d %s", w.Code, w.Body.String())
	}
}

func TestOwnerListsScheduledBulkRunsWithoutSettingsGrant(t *testing.T) {
	f, send := jobsBrowser(t)
	f.read, f.update = false, false
	f.run.ScheduleID = scheduleID
	f.ownedRuns = []jobs.Job{f.run}
	for _, path := range []string{"/jobs", "/jobs?scheduleId=" + scheduleID + "&limit=5&offset=2"} {
		w := send("GET", path, "")
		want := ownedListQuery{"account", "", 50, 0}
		if strings.Contains(path, "?") {
			want = ownedListQuery{"account", scheduleID, 5, 2}
		}
		var runs []map[string]any
		if w.Code != 200 || f.ownedQuery != want || f.settingsAction != "" || json.Unmarshal(w.Body.Bytes(), &runs) != nil || len(runs) != 1 || runs[0]["scheduleId"] != scheduleID || strings.Contains(w.Body.String(), "secret") {
			t.Fatalf("owned list %s: %d %s, query=%+v", path, w.Code, w.Body, f.ownedQuery)
		}
	}
	f.ownedRuns = nil
	if w := send("GET", "/jobs?scheduleId="+webJobID, ""); w.Code != 200 || strings.TrimSpace(w.Body.String()) != "[]" {
		t.Fatalf("unknown schedule: %d %s", w.Code, w.Body)
	}
	for _, query := range []string{"?subjectId=other", "?group=storage", "?scheduleId=undefined", "?scheduleId=" + scheduleID + "&scheduleId=" + webJobID, "?limit=0", "?limit=101", "?offset=1000001"} {
		w := send("GET", "/jobs"+query, "")
		if w.Code != 400 {
			t.Errorf("%s: %d %s", query, w.Code, w.Body)
		}
	}
	if w := send("GET", "/jobs", "{}", "Idempotency-Key", "only-on-POST"); w.Code != 400 {
		t.Errorf("unexpected list body: %d %s", w.Code, w.Body)
	}
	if w := call(NewRouter(origin, Providers{Sessions: new(testIAM)}), "GET", "/jobs", ""); w.Code != 401 {
		t.Fatalf("anonymous list: %d %s", w.Code, w.Body)
	}
	f.read = true
	for _, path := range []string{"/admin/jobs/runs", "/jobs/" + f.run.ID} {
		w := send("GET", path, "")
		if w.Code != 200 || !strings.Contains(w.Body.String(), `"scheduleId":"`+scheduleID+`"`) {
			t.Fatalf("inconsistent schedule association in %s: %d %s", path, w.Code, w.Body)
		}
	}
}

func (*jobFixture) VisibleImportIssues(context.Context, access.Principal, []records.FieldError) []records.FieldError {
	return nil
}

func TestImportReportFallsBackToPositionWhenAccessIsLost(t *testing.T) {
	actor := access.Principal{SubjectID: records.NewID()}
	job := jobs.Job{SubjectID: actor.SubjectID, ID: records.NewID(), Group: bulk.Group, Kind: bulk.ImportKind, State: "failed", LastError: jobs.FailurePermanent, RowFailure: &jobs.RowFailure{Row: 8, Issues: []records.FieldError{{Object: "Hidden", Field: "hidden", Code: "required"}}}}
	rt := Router{jobs: JobServices{Bulk: &jobFixture{}}}
	got := rt.summarizeOwnedJob(t.Context(), actor, job)
	if got.RowFailure.Row != 8 || len(got.RowFailure.Issues) != 0 || got.Diagnostic.EventID != job.ID || got.Diagnostic.Reasons[0].Row != 8 || got.Diagnostic.Reasons[0].Target.Scope != "job" || len(job.RowFailure.Issues) != 1 {
		t.Fatalf("%+v", got)
	}
	job.RowFailure.SourceRow = 9
	sheet := rt.summarizeOwnedJob(t.Context(), actor, job)
	if sheet.RowFailure.Row != 8 || sheet.RowFailure.SourceRow != 9 || sheet.Diagnostic.Reasons[0].Row != 9 || len(sheet.RowFailure.Issues) != 0 {
		t.Fatalf("expected only the worksheet position: %+v", sheet)
	}
}
