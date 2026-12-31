package app

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/cookiejar"

	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"mpcrm/internal/config"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
	"mpcrm/internal/postgres"
	testmetadata "mpcrm/internal/testutil/metadata"
)

// Each test database, HTTP listener and worker belongs solely to this fixture.
// Job registration, HTTP session checks and record permissions are the same as in the daemon.
func TestBrowserRunsPagedImportAndExportWithCurrentRecordAccess(t *testing.T) {
	pool := testmetadata.Database(t)
	ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
	defer cancel()
	conn := pool.Config().ConnConfig
	db, err := postgres.Open(ctx, config.PostgresConfig{User: conn.User, Password: conn.Password, Host: conn.Host, Port: int(conn.Port), Database: conn.Database})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	configDir := t.TempDir()
	catalog := databaseCatalogService(configDir, filepath.Join(t.TempDir(), "state"), db)
	if err = catalog.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	repo := db.SessionRepository()
	if err = repo.Prepare(ctx, true); err != nil {
		t.Fatal(err)
	}
	sessions := iam.NewSessionManager(repo, nil, time.Hour, false)
	accounts := db.Accounts()
	recordsRepo := db.Records(catalog.Snapshot).WithRolePublication(catalog.PublishPendingRoles)
	queue, err := db.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := queue.EnsureTrashRetention(ctx); err != nil {
		t.Fatal(err)
	}
	recordsRepo, checkOutgoing := withOutgoingReceiver(t, recordsRepo)
	configured, handlers := jobServices(queue, recordsRepo, catalog.Snapshot, nil)
	handlers.RegisterRecovery(workflows.Group, workflows.JobKind, recordsRepo.RunWorkflow)
	providers := webProviders(accounts, sessions, catalog, recordsRepo)
	providers.Jobs = configured
	server, err := openHTTP(config.Config{HTTPAddress: "127.0.0.1:0", HTTPTrustedOrigin: graphOrigin}, sessions, providers, recordAPI{repository: recordsRepo, keys: accounts, snapshot: catalog.Snapshot})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Shutdown(context.Background())
	workerCtx, stopWorker := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() { defer close(done); jobs.NewRunner(queue, handlers, 2).Run(workerCtx) }()
	defer func() { stopWorker(); <-done }()
	register := func(login, invite string) (recordHTTPFixture, string) {
		t.Helper()
		jar, err := cookiejar.New(nil)
		if err != nil {
			t.Fatal(err)
		}
		client := recordHTTPFixture{T: t, addr: "http://" + server.Addr().String(), client: &http.Client{Jar: jar, Timeout: 10 * time.Second}}
		creds := map[string]string{"login": login, "password": rand.Text()}
		if invite != "" {
			creds["invitationKey"] = invite
		}
		const auth = "/api/web/iam/"
		client.call("POST", auth+"register", creds, 201, nil)
		delete(creds, "invitationKey")
		var challenge struct{ CSRFToken string }
		client.call("POST", auth+"login/challenge", nil, 200, &challenge)
		client.csrf = challenge.CSRFToken
		client.call("POST", auth+"login", creds, 200, &challenge)
		client.csrf = challenge.CSRFToken
		var session struct{ SubjectID string }
		client.call("GET", auth+"session", nil, 200, &session)
		return client, session.SubjectID
	}
	admin, adminID := register("jobs-admin@example.com", "")
	invite, err := accounts.IssueInvitation(ctx, iam.Principal{SubjectID: adminID}, "jobs-reader@example.com", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	member, memberID := register("jobs-reader@example.com", invite)
	type object = map[string]any
	const manager = "/api/web/admin/metadata"
	const aclPath = "/api/web/admin/acl/JobSample"
	var published struct{ Revision string }
	admin.call("GET", manager, nil, 200, &published)
	admin.call("POST", manager, object{"revision": published.Revision, "objects": map[string]json.RawMessage{"JobSample": json.RawMessage(`{"fields":{"memo":{"type":"short_text"},"limited":{"type":"short_text","settings":{"maxLength":5}}}}`)}}, 200, nil)
	var role records.Row
	admin.call("POST", admin.recordsPath("Role"), object{"values": object{"name": "Batch reader", "key": "batchReader", "users": []object{{"id": memberID}}}}, 201, &role)
	admin.grantRole("batchReader", func(def *metadata.RoleTemplate) {
		def.Admin["crm"]["read"] = true
		def.Admin["tasks"]["read"] = true
	}, map[string][]string{"Task": {"read", "update"}})
	setRead := func(grant bool) {
		t.Helper()
		rows := []records.RoleGrant{}
		if grant {
			rows = append(rows, records.RoleGrant{RoleID: role.ID, Action: "read", Scope: "all"})
		}
		var policy metadata.ACLView
		admin.call("GET", aclPath, nil, 200, &policy)
		rows = append(rows, grantsForRole(policy.ObjectACL, metadata.GeneralRoleID)...)
		admin.call("PUT", aclPath, object{"revision": policy.Revision, "grants": rows}, 204, nil)
	}
	setRead(true)
	checkWorkflowMonitor(t, admin, member, memberID)
	const settings = "/api/web/admin/jobs/"
	member.call("GET", settings+"queues", nil, 403, nil)
	var added jobs.Queue
	admin.call("POST", settings+"groups/bulk/queues", nil, 201, &added)
	if added.Group != "bulk" || !records.ValidID(added.ID) {
		t.Fatal("wrong overflow queue", added)
	}
	schedule := object{"group": "bulk", "kind": "record_export", "cron": "0 0 1 1 *", "timezone": "UTC", "enabled": true, "payload": object{"object": "JobSample"}}
	var system []jobs.Schedule
	admin.call("GET", settings+"schedules", nil, 200, &system)
	if len(system) != 1 || system[0].Kind != postgres.TrashRetentionKind || system[0].SubjectID != "" {
		t.Fatal(system)
	}
	admin.call("POST", settings+"schedules", object{"group": "bulk", "kind": postgres.TrashRetentionKind, "cron": "0 0 * * *", "enabled": true, "payload": object{}}, 400, nil)
	admin.call("PUT", settings+"schedules/"+system[0].ID, schedule, 404, nil)
	admin.call("DELETE", settings+"schedules/"+system[0].ID, nil, 404, nil)
	var saved struct{ ID, SubjectID string }
	admin.call("POST", settings+"schedules", schedule, 201, &saved)
	if !records.ValidID(saved.ID) || saved.SubjectID != adminID {
		t.Fatal("schedule missing actor", saved)
	}
	// Advance only the disposable schedule and discover its run using the
	// same owner endpoint a browser uses. No administrator history is needed.
	ownedURL := func(scheduleID string) string { return "/api/web/jobs?scheduleId=" + scheduleID }
	awaitScheduled := func(owner recordHTTPFixture, scheduleID string) string {
		t.Helper()
		if _, err := pool.Exec(ctx, "UPDATE mpcrm_jobs.schedules SET next_run=clock_timestamp()-interval '1 minute' WHERE id=$1", scheduleID); err != nil {
			t.Fatal(err)
		}
		poll := time.NewTicker(35 * time.Millisecond)
		defer poll.Stop()
		for {
			var runs []jobs.Job
			owner.call("GET", ownedURL(scheduleID), nil, 200, &runs)
			if len(runs) > 0 {
				if len(runs) != 1 || runs[0].ScheduleID != scheduleID || runs[0].Kind != "record_export" || runs[0].State == "failed" {
					t.Fatalf("unexpected scheduled run: %+v", runs)
				}
				if runs[0].State == "succeeded" {
					return runs[0].ID
				}
			}
			select {
			case <-ctx.Done():
				t.Fatal("durable schedule did not submit the export")
			case <-poll.C:
			}
		}
	}
	scheduledRun := awaitScheduled(admin, saved.ID)
	var visible []jobs.Job
	member.call("GET", ownedURL(saved.ID), nil, 200, &visible)
	if len(visible) != 0 {
		t.Fatal("another owner's scheduled work was listed")
	}
	member.call("GET", "/api/v1/jobs", nil, 404, nil)
	admin.call("GET", "/api/web/jobs/"+scheduledRun, nil, 200, nil)
	member.call("GET", "/api/web/jobs/"+scheduledRun, nil, 404, nil)
	// The role editor rejects an update grant without read. The rejected
	// operation must not make a schedule accessible on this session.
	const editor = "/api/web/admin/acl/roles/batchReader"
	var inspection metadata.RoleInspection
	admin.call("GET", editor, nil, 200, &inspection)
	inspection.Definition.Settings["system"] = metadata.SectionAccess{Update: true}
	admin.call("PUT", editor, inspection.RoleView, 400, nil)
	member.call("GET", settings+"schedules", nil, 403, nil)
	member.call("PUT", settings+"schedules/"+saved.ID, schedule, 403, nil)
	// A jobs manager may retire a schedule but cannot take ownership.
	admin.grantRole("batchReader", func(def *metadata.RoleTemplate) {
		def.Settings["system"] = metadata.SectionAccess{Read: true, Update: true, DenyRead: []string{"storage", "audit"}}
	}, nil)
	member.call("GET", settings+"schedules", nil, 200, nil)
	member.call("PUT", settings+"schedules/"+saved.ID, schedule, 404, nil)
	member.call("DELETE", settings+"schedules/"+saved.ID, nil, 204, nil)
	admin.call("GET", ownedURL(saved.ID), nil, 200, &visible)
	if len(visible) != 1 || visible[0].ID != scheduledRun {
		t.Fatal("deleting the schedule lost its run history", visible)
	}
	var delegated struct{ ID, SubjectID string }
	member.call("POST", settings+"schedules", schedule, 201, &delegated)
	if delegated.SubjectID != memberID {
		t.Fatal("created schedule for wrong owner")
	}
	delegatedRun := awaitScheduled(member, delegated.ID)
	member.call("GET", "/api/web/jobs/"+delegatedRun+"/result", nil, 200, nil)
	admin.call("GET", ownedURL(delegated.ID), nil, 200, &visible)
	if len(visible) != 0 {
		t.Fatal("administrator saw another user's work through the owner endpoint")
	}
	const path = "/api/web/jobs/"
	rows := make([]object, 200)
	for i := range rows {
		rows[i] = object{"values": object{"name": fmt.Sprintf("row %03d", i), "memo": "imported"}}
	}
	payload := object{"object": "JobSample", "rows": rows, "batchSize": 200}
	oversizedImport := object{"object": "JobSample", "rows": append(rows, rows[0]), "batchSize": 1}
	admin.call("POST", path+"imports", oversizedImport, 400, nil)
	member.call("POST", path+"imports", payload, 403, nil)
	var imp jobs.Job
	submit := admin
	submit.idempotencyKey = "request-id"
	submit.call("POST", path+"imports", payload, 202, &imp)
	if !records.ValidID(imp.ID) {
		t.Fatal("missing import ID")
	}
	member.call("GET", path+imp.ID, nil, 404, nil)
	wait := func(client recordHTTPFixture, id string, want int64) {
		t.Helper()
		tick := time.NewTicker(35 * time.Millisecond)
		defer tick.Stop()
		for {
			var j jobs.Job
			client.call("GET", path+id, nil, 200, &j)
			switch j.State {
			case "succeeded":
				if j.Processed != want {
					t.Fatalf("processed %d, want %d", j.Processed, want)
				}
				return
			case "failed":
				t.Fatalf("job %s failed after %d rows", id, j.Processed)
			}
			select {
			case <-ctx.Done():
				t.Fatalf("job %s remained %s", id, j.State)
			case <-tick.C:
			}
		}
	}
	wait(admin, imp.ID, int64(len(rows)))
	var replay jobs.Job
	submit.call("POST", path+"imports", payload, 202, &replay)
	if replay.ID != imp.ID || replay.State != "succeeded" || replay.Processed != int64(len(rows)) {
		t.Fatal("wrong replayed import", replay)
	}
	submit.call("POST", path+"imports", oversizedImport, 400, nil)
	submit.call("POST", path+"imports", object{"object": "JobSample", "rows": rows, "batchSize": 1}, 409, nil)
	exporter := member
	exporter.idempotencyKey = "request-id"
	export := object{"object": "JobSample", "batchSize": 120}
	var exp jobs.Job
	exporter.call("POST", path+"exports", export, 202, &exp)
	wait(member, exp.ID, int64(len(rows)))
	exporter.call("POST", path+"exports", export, 202, &replay)
	if replay.ID != exp.ID || replay.State != "succeeded" || replay.Processed != int64(len(rows)) {
		t.Fatal("wrong replayed export", replay)
	}
	exporter.call("POST", path+"exports", object{"object": "JobSample"}, 409, nil)
	admin.call("GET", path+exp.ID+"/result", nil, 404, nil)
	type page struct {
		Number *int64
		Rows   []records.Row
	}
	seen := map[string]bool{}
	var ids []string
	for cursor, want := range []int{120, 80, 0} {
		var p page
		member.call("GET", fmt.Sprintf("%s%s/result?after=%d", path, exp.ID, cursor), nil, 200, &p)
		if len(p.Rows) != want || (p.Number == nil) != (want == 0) || (p.Number != nil && *p.Number != int64(cursor+1)) {
			t.Fatalf("page after %d: number %v, %d rows", cursor, p.Number, len(p.Rows))
		}
		for _, row := range p.Rows {
			if seen[row.ID] || row.Values["memo"] != "imported" {
				t.Fatal("duplicated or incorrect export row", row.ID)
			}
			seen[row.ID] = true
			ids = append(ids, row.ID)
		}
	}
	if len(seen) != len(rows) {
		t.Fatal("lost rows across page boundaries")
	}
	oversizedSelection := object{"object": "JobSample", "ids": append(ids, records.NewID()), "batchSize": 1}
	member.call("POST", path+"exports", oversizedSelection, 400, nil)
	schedule["payload"] = oversizedSelection
	member.call("POST", settings+"schedules", schedule, 400, nil)
	member.call("PUT", settings+"schedules/"+delegated.ID, schedule, 400, nil)
	slices.Reverse(ids)
	var selected jobs.Job
	member.call("POST", path+"exports", object{"object": "JobSample", "ids": ids, "batchSize": 200}, 202, &selected)
	wait(member, selected.ID, int64(len(ids)))
	var result page
	member.call("GET", path+selected.ID+"/result", nil, 200, &result)
	if len(result.Rows) != len(ids) {
		t.Fatal("lost selected rows", len(result.Rows))
	}
	for i, row := range result.Rows {
		if row.ID != ids[i] {
			t.Fatal("selection order changed", i)
		}
	}
	setRead(false)
	exporter.call("POST", path+"exports", export, 403, nil)
	member.call("GET", path+exp.ID+"/result", nil, 403, nil)
	member.call("POST", path+"exports", object{"object": "JobSample"}, 403, nil)
	// Use the browser cookie and CSRF token for a second representation of the
	// same import route. A malformed final line must never enqueue the first row.
	streamBatch := func(client recordHTTPFixture, input string, batch, want int) jobs.Job {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, "POST", fmt.Sprintf("%s%simports?object=JobSample&batchSize=%d", client.addr, path, batch), strings.NewReader(input))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Origin", graphOrigin)
		req.Header.Set("X-CSRF-Token", client.csrf)
		req.Header.Set("Content-Type", "application/x-ndjson")
		if client.idempotencyKey != "" {
			req.Header.Set("Idempotency-Key", client.idempotencyKey)
		}
		resp, err := client.client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != want {
			t.Fatalf("streamed import returned %d, want %d", resp.StatusCode, want)
		}
		var result jobs.Job
		if want == 202 {
			if err = json.NewDecoder(resp.Body).Decode(&result); err != nil {
				t.Fatal(err)
			}
		}
		return result
	}
	stream := func(client recordHTTPFixture, input string, want int) jobs.Job {
		t.Helper()
		return streamBatch(client, input, 1, want)
	}
	const line = `{"values":{"name":"Streamed row","memo":"imported"}}` + "\n"
	var before, after []jobs.Job
	admin.call("GET", settings+"runs?group=bulk", nil, 200, &before)
	streamBatch(admin, line, 201, 400)
	stream(member, line, 403)
	stream(admin, line+`{"values":false}`, 400)
	admin.call("GET", settings+"runs?group=bulk", nil, 200, &after)
	if len(after) != len(before) {
		t.Fatal("rejected stream enqueued a job")
	}
	largeFile := streamBatch(admin, strings.Repeat(line, 201), 200, 202)
	wait(admin, largeFile.ID, 201)
	var all jobs.Job
	admin.call("POST", path+"exports", object{"object": "JobSample", "batchSize": 200}, 202, &all)
	wait(admin, all.ID, int64(len(rows)+201))
	stream(submit, line+line, 409)
	submit.idempotencyKey = "stream-request"
	streamed := stream(submit, line+line, 202)
	wait(admin, streamed.ID, 2)
	if repeat := stream(submit, line+line, 202); repeat.ID != streamed.ID || repeat.Processed != 2 || repeat.State != "succeeded" {
		t.Fatal("wrong replayed stream", repeat)
	}
	stream(submit, line, 409)

	var failed jobs.Job
	failing := object{"object": "JobSample", "batchSize": 2, "rows": []object{
		{"values": object{"name": "committed first"}},
		{"values": object{"name": "committed second"}},
		{"values": object{"name": "rolled back third"}},
		{"values": object{"name": "invalid fourth", "limited": "too long"}},
	}}
	submit.idempotencyKey = "failed-request"
	submit.call("POST", path+"imports", failing, 202, &failed)
	assertFailure := func(id string, wantProcessed, wantRow int64) {
		t.Helper()
		var status struct {
			jobs.Job
			RowFailure *jobs.RowFailure
		}
		poll := time.NewTicker(35 * time.Millisecond)
		defer poll.Stop()
		for {
			admin.call("GET", path+id, nil, 200, &status)
			if status.State == "failed" {
				break
			}
			if status.State == "succeeded" {
				t.Fatal("invalid import succeeded")
			}
			select {
			case <-ctx.Done():
				t.Fatal("invalid import did not finish")
			case <-poll.C:
			}
		}
		if status.LastError != jobs.FailurePermanent || status.Processed != wantProcessed || status.RowFailure == nil || status.RowFailure.Row != wantRow || len(status.RowFailure.Issues) != 1 {
			t.Fatalf("missing source row and validation detail: %+v", status)
		}
		issue := status.RowFailure.Issues[0]
		if issue.Object != "JobSample" || issue.Field != "limited" || issue.Code != "max_length" || issue.Params["maxLength"] != float64(5) {
			t.Fatalf("wrong validation issue: %+v", issue)
		}
		member.call("GET", path+id, nil, 404, nil)
	}
	assertFailure(failed.ID, 2, 4)
	var failedReplay struct {
		jobs.Job
		RowFailure *jobs.RowFailure
	}
	submit.call("POST", path+"imports", failing, 202, &failedReplay)
	if failedReplay.ID != failed.ID || failedReplay.State != "failed" || failedReplay.Processed != 2 || failedReplay.RowFailure == nil || failedReplay.RowFailure.Row != 4 {
		t.Fatal("failed replay lost progress or diagnostics", failedReplay)
	}
	submit.idempotencyKey = "failed-stream"
	invalidInput := line + `{"values":{"name":"invalid second","limited":"too long"}}` + "\n"
	invalidStream := stream(submit, invalidInput, 202)
	assertFailure(invalidStream.ID, 1, 2)
	if repeat := stream(submit, invalidInput, 202); repeat.ID != invalidStream.ID || repeat.Processed != 1 || repeat.State != "failed" {
		t.Fatal("failed stream lost progress", repeat)
	}
	stream(submit, line, 409)
	// The same runner also consumes record commands. A retry of the original
	// HTTP request must observe its job ID even after the job discarded its input.
	checkQueuedRecordUpdate(t, ctx, admin)
	checkBrowserSheetJobs(t, admin, member, wait)
	// Advance only this database's protected schedule. Verify that the
	// registered worker consumes it without a browser identity.
	if _, err := pool.Exec(ctx, "UPDATE mpcrm_jobs.schedules SET next_run=now() WHERE id=$1", system[0].ID); err != nil {
		t.Fatal(err)
	}
	poll := time.NewTicker(35 * time.Millisecond)
	defer poll.Stop()
	for {
		var runs []jobs.Job
		admin.call("GET", settings+"runs?group=bulk", nil, 200, &runs)
		finished := false
		for _, run := range runs {
			if run.ScheduleID == system[0].ID {
				if run.State == "failed" {
					t.Fatal(run)
				}
				finished = run.State == "succeeded"
				break
			}
		}
		if finished {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("retention did not finish")
		case <-poll.C:
		}
	}
	var operational []map[string]json.RawMessage
	admin.call("GET", settings+"runs?group=bulk", nil, 200, &operational)
	for _, run := range operational {
		if _, exists := run["rowFailure"]; exists {
			t.Fatal("global history disclosed owner diagnostics")
		}
	}
	checkOutgoing(admin)
}
