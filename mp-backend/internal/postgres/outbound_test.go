package postgres

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
)

func TestWebhookEventDeliveryUsesLiveGrantsAndStableIDs(t *testing.T) {
	ctx := t.Context()
	r, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"detail":{"type":"short_text"}}}`)}})
	accounts := r.service.Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "Client", []string{iam.RecordReadScope})
	if err != nil {
		t.Fatal(err)
	}
	api, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	role := fCreate(t, r, admin, "Role", map[string]any{"name": "View", "key": "viewer", "users": []any{map[string]any{"id": key.UserID}}})
	grants := []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}, {RoleID: role.ID, Action: "read_feed", Scope: "all"}}
	publish := func(grants []records.RoleGrant) {
		t.Helper()
		if err := r.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: grants}); err != nil {
			t.Fatal(err)
		}
	}
	publish(grants)
	var master [32]byte
	rand.Read(master[:])
	input := integrations.Subscribe{KeyID: key.ID, Object: "Note", Actions: []string{"update", "create"}, Endpoint: "https://receiver.example.test/private-path"}
	var issued integrations.IssuedSubscription
	var calls []integrations.EventEnvelope
	retry := true
	open := func() *integrations.Outbound {
		t.Helper()
		hooks, err := integrations.NewOutbound(r, master[:], func(ctx context.Context, endpoint, id string, body, secret []byte, headers map[string]string) (int, error) {
			if endpoint != input.Endpoint || base64.RawURLEncoding.EncodeToString(secret) != issued.Secret {
				t.Fatal("wrong webhook credentials")
			}
			if id == "workflow-1" && string(body) == `{"value":1}` {
				if deadline, ok := ctx.Deadline(); !ok || time.Until(deadline) > 2*time.Second || headers["Accept-Language"] != "ru" {
					t.Fatal("missing workflow request metadata")
				}
				return 202, nil
			}
			if len(headers) != 0 {
				t.Fatal("unexpected webhook request metadata")
			}
			var msg integrations.EventEnvelope
			if json.Unmarshal(body, &msg) != nil || msg.DeliveryID != id || msg.SubscriptionID != issued.ID {
				t.Fatal("invalid envelope")
			}
			calls = append(calls, msg)
			if retry {
				return 503, nil
			}
			return 204, nil
		})
		if err != nil {
			t.Fatal(err)
		}
		return hooks
	}
	hooks := open()
	if _, err := hooks.Subscribe(ctx, api, input); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal("API key administered destinations", err)
	}
	issued, err = hooks.Subscribe(ctx, admin, input)
	if err != nil || len(issued.Secret) != 43 {
		t.Fatal("missing webhook", err)
	}
	if _, err := hooks.Subscribe(ctx, admin, input); !errors.Is(err, records.ErrConflict) {
		t.Fatal("duplicate subscription", err)
	}
	list, err := hooks.List(ctx, admin, key.ID)
	if err != nil || len(list) != 1 || list[0].ID != issued.ID || list[0].Origin != "https://receiver.example.test" {
		t.Fatal(list, err)
	}
	var sealed []byte
	secret, err := base64.RawURLEncoding.DecodeString(issued.Secret)
	if err != nil || pool.QueryRow(ctx, "SELECT sealed FROM "+webhookSubscriptions+" WHERE id=$1", issued.ID).Scan(&sealed) != nil ||
		bytes.Contains(sealed, secret) || bytes.Contains(sealed, []byte("private-path")) {
		t.Fatal("secret material in plaintext")
	}
	// Force the producer's queue insert to fail. The record and history
	// must both roll back even though the journal write has already run.
	if _, err := r.Create(ctx, admin, "Note", records.Change{Values: map[string]any{"name": "Must roll back"}}); err == nil {
		t.Fatal("create without queue committed")
	}
	if rows, err := r.List(ctx, admin, "Note", records.ListOptions{Limit: 10}); err != nil || len(rows) != 0 {
		t.Fatal("record survived a failed enqueue", err)
	}
	queue, err := r.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f := workflowFixture{T: t, RecordRepository: r.RecordRepository, pool: pool, admin: admin, queue: queue}
	f.publish("audit", `{"label":"On create","object":"Note","scope":"record","trigger":{"events":["create"]},
		"start":"done","nodes":{"done":{"kind":"end"}}}`)
	// A missing event binding aborts the already prepared process and the
	// webhook insertion as well as the journal append and business edit.
	if _, err := pool.Exec(ctx, `CREATE FUNCTION refuse_link() RETURNS trigger LANGUAGE plpgsql AS
		$$ BEGIN RETURN NULL; END $$;
		CREATE TRIGGER refuse_link BEFORE UPDATE OF cause ON `+workflowRuns+`
		FOR EACH ROW EXECUTE FUNCTION refuse_link()`); err != nil {
		t.Fatal(err)
	}
	refused := records.NewID()
	if _, err := r.Create(ctx, admin, "Note", records.Change{ID: refused, Values: map[string]any{"name": "Rejected"}}); !errors.Is(err, records.ErrUnavailable) {
		t.Fatal("missing event link was accepted", err)
	}
	if _, err := pool.Exec(ctx, "DROP TRIGGER refuse_link ON "+workflowRuns); err != nil {
		t.Fatal(err)
	}
	var leaked bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS (SELECT FROM `+lifecycle+` WHERE id=$1)
		OR EXISTS (SELECT FROM `+recordChanges+` WHERE record_id=$1)
		OR EXISTS (SELECT FROM `+workflowRuns+`)
		OR EXISTS (SELECT FROM mpcrm_jobs.jobs WHERE kind IN ($2,$3))`,
		refused, workflows.JobKind, integrations.OutboundKind).Scan(&leaked); err != nil || leaked {
		t.Fatal("partial history commit", leaked, err)
	}
	claim := func() jobs.Job {
		t.Helper()
		j, err := queue.Claim(ctx, []string{integrations.OutboundKind}, time.Minute)
		if err != nil || j.SubjectID != key.UserID || strings.Contains(string(j.Payload), "secret") || strings.Contains(string(j.Payload), "private-path") || strings.Contains(string(j.Payload), issued.Secret) {
			t.Fatal("wrong delivery job", err)
		}
		return j
	}
	run := func(j jobs.Job, count int64) {
		t.Helper()
		step, err := hooks.Run(ctx, j)
		if err != nil || !step.Done || step.Processed != count {
			t.Fatal(step, err)
		}
		if err := queue.Finish(ctx, j, step); err != nil {
			t.Fatal(err)
		}
	}
	empty := func() {
		t.Helper()
		if _, err := queue.Claim(ctx, []string{integrations.OutboundKind}, time.Minute); !errors.Is(err, jobs.ErrEmpty) {
			t.Fatal("unexpected delivery", err)
		}
	}
	h := replayHTTP{recordhttp.Handler{Repository: r.RecordRepository, Snapshot: r.snapshot}, admin}
	var row records.Row
	for range 2 {
		status, body, err := h.execute(t, "POST", "/records/Note", `{"values":{"name":"public","detail":"secret"}}`, "same-command")
		if err != nil || status != 201 || json.Unmarshal([]byte(body), &row) != nil {
			t.Fatal(status, err)
		}
	}
	j := claim()
	var linked int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM `+workflowRuns+` r
		JOIN `+recordChanges+` h ON r.cause='event:'||h.event_id||':'
		JOIN mpcrm_jobs.jobs j ON j.payload->>'ID'=r.id::text
		WHERE h.record_id=$1 AND h.event_id=($2::json->>'eventId')::bigint`, row.ID, j.Payload).Scan(&linked); err != nil || linked != 1 {
		t.Fatal("replay did not preserve the shared workflow and webhook event", linked, err)
	}
	if _, err := hooks.Run(ctx, j); err == nil || errors.Is(err, jobs.ErrPermanent) || len(calls) != 1 || calls[0].Event.After["detail"] != "secret" {
		t.Fatal("first attempt", err)
	}
	if err := queue.Fail(ctx, j, 0, false, jobs.Failure{Code: jobs.FailureHandler}); err != nil {
		t.Fatal(err)
	}
	grants[1].Fields = []string{"name"}
	publish(grants)
	if _, err := accounts.RotateRecordKey(ctx, admin, key.ID); err != nil {
		t.Fatal(err)
	}
	hooks = open()
	retry = false
	replay := claim()
	run(replay, 1)
	if len(calls) != 2 || calls[1].DeliveryID != j.ID || calls[1].Event.EventID != calls[0].Event.EventID ||
		len(calls[1].Event.After) != 1 || calls[1].Event.After["name"] != "public" {
		t.Fatal("retry did not re-project from current grants")
	}
	empty()
	if _, err := hooks.Run(ctx, j); !errors.Is(err, jobs.ErrLeaseLost) {
		t.Fatal("stale worker", err)
	}
	row, err = r.Update(ctx, admin, "Note", row.ID, records.Change{Version: row.Version, Values: map[string]any{"detail": "secret2"}})
	if err != nil {
		t.Fatal(err)
	}
	run(claim(), 0)
	if err := r.Delete(ctx, admin, "Note", row.ID, row.Version); err != nil {
		t.Fatal(err)
	}
	empty()
	fCreate(t, r, admin, "Note", map[string]any{"name": "missing read_feed"})
	publish(grants[:1])
	run(claim(), 0)
	publish(grants)
	if err := hooks.CheckDestination(ctx, admin, issued.ID); err != nil {
		t.Fatal(err)
	}
	payload := workflows.HTTPPayload{
		Body: []byte(`{"value":1}`), TimeoutSeconds: 2, Headers: map[string]string{"Accept-Language": "ru"},
	}
	if err := hooks.SendWorkflow(ctx, admin, issued.ID, "workflow-1", payload); err != nil {
		t.Fatal(err)
	}
	other, err := accounts.IssueRecordKey(ctx, admin, "Other", []string{iam.RecordReadScope})
	if err != nil {
		t.Fatal(err)
	}
	foreign, err := accounts.AuthenticateKey(ctx, other.Token)
	if err != nil {
		t.Fatal(err)
	}
	if err := hooks.CheckDestination(ctx, foreign, issued.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("foreign workflow destination", err)
	}
	fCreate(t, r, admin, "Note", map[string]any{"name": "unsubscribed"})
	if err := hooks.Delete(ctx, admin, issued.ID); err != nil {
		t.Fatal(err)
	}
	issued, err = hooks.Subscribe(ctx, admin, input)
	if err != nil {
		t.Fatal(err)
	}
	run(claim(), 0)
	fCreate(t, r, admin, "Note", map[string]any{"name": "revoked"})
	if err := accounts.RevokeRecordKey(ctx, admin, key.ID); err != nil {
		t.Fatal(err)
	}
	run(claim(), 0)
	if err := hooks.SendWorkflow(ctx, admin, issued.ID, "workflow-1", payload); !errors.Is(err, jobs.ErrPermanent) {
		t.Fatal("revoked workflow destination", err)
	}
	fCreate(t, r, admin, "Note", map[string]any{"name": "after revocation"})
	empty()
	if len(calls) != 2 {
		t.Fatal("unexpected send", len(calls))
	}
}
