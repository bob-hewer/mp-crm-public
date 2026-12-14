package postgres

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/jackc/pgx/v5"

	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/preferences"
	"mpcrm/internal/core/push"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

func browserSubscription(t *testing.T) push.Subscription {
	t.Helper()
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return push.Subscription{Endpoint: "https://fcm.googleapis.com/fcm/send/sub", Keys: push.Keys{
		Auth: base64.RawURLEncoding.EncodeToString(make([]byte, 16)), P256dh: base64.RawURLEncoding.EncodeToString(key.PublicKey().Bytes()),
	}}
}

func TestPushSubscriptionExpiryAndAtomicEnqueue(t *testing.T) {
	ctx := t.Context()
	r, pool, p := recordFixture(t, nil)
	db := &Service{sessionPool: pool}
	queue, err := db.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	key, err := r.PushPublicKey(ctx, p)
	if err != nil || key == "" {
		t.Fatal("missing installation key", err)
	}
	if err := db.PublishCatalog(ctx, r.snapshot(), false); err != nil {
		t.Fatal(err)
	}
	if again, err := r.PushPublicKey(ctx, p); err != nil || again != key {
		t.Fatal("publication rotated key", err)
	}
	sub := browserSubscription(t)
	if err := r.SubscribePush(ctx, iam.Principal{SubjectID: p.SubjectID, KeyID: records.NewID()}, sub); !errors.Is(err, iam.ErrInvalidCredential) {
		t.Fatal(err)
	}
	expires := time.Now().Add(time.Hour).UnixMilli()
	sub.ExpirationTime = &expires
	for range 2 {
		if err := r.SubscribePush(ctx, p, sub); err != nil {
			t.Fatal(err)
		}
	}
	notice := records.NewID()
	rollback := errors.New("notification rolled back")
	err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		if err := enqueueInboxPush(ctx, tx, p.SubjectID, notice, records.Mention); err != nil {
			return err
		}
		return rollback
	})
	if !errors.Is(err, rollback) {
		t.Fatal(err)
	}
	if jobsList, err := queue.ListJobs(ctx, jobs.Filter{Group: push.Group}); err != nil || len(jobsList) != 1 || jobsList[0].Kind != push.ExpireKind {
		t.Fatal(jobsList, err)
	}
	if _, err := queue.Claim(ctx, []string{push.ExpireKind}, time.Minute); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal("premature cleanup", err)
	}
	if _, err := pool.Exec(ctx, `UPDATE mpcrm_records.push_subscriptions SET expires_at=now()-interval '1 second'; UPDATE mpcrm_jobs.jobs SET due=now()`); err != nil {
		t.Fatal(err)
	}
	if enabled, err := r.PushEnabled(ctx, p, sub.Endpoint); err != nil || enabled {
		t.Fatal("expired subscription still enabled", err)
	}
	j, err := queue.Claim(ctx, []string{push.ExpireKind}, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	worker := push.Worker{Store: r}
	if step, err := worker.Run(ctx, j); err != nil || !step.Committed || step.Processed != 1 {
		t.Fatal(step, err)
	}
	var count int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM mpcrm_records.push_subscriptions`).Scan(&count); err != nil || count != 0 {
		t.Fatal(count, err)
	}
}

func TestPushRechecksAccessAfterRetryAndFencesRevocation(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	queue, err := repo.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	accounts := repo.service.Accounts()
	invite, err := accounts.IssueInvitation(ctx, admin, "recipient", time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if err := iam.NewRegistration(accounts).Register(ctx, "recipient", "adequate test password", &invite); err != nil {
		t.Fatal(err)
	}
	id, _, err := accounts.Credential(ctx, "recipient")
	if err != nil {
		t.Fatal(err)
	}
	member := iam.Principal{SubjectID: id}
	role := fCreate(t, repo, admin, "Role", map[string]any{"name": "View", "key": "viewer", "users": []any{map[string]any{"id": id}}})
	grants := []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}, {RoleID: role.ID, Action: "read_feed", Scope: "all"}}
	publish := func(grants []records.RoleGrant) {
		t.Helper()
		if err := repo.publishACL(ctx, admin, "Note", records.ObjectACL{Grants: grants}); err != nil {
			t.Fatal(err)
		}
	}
	publish(grants)
	note := fCreate(t, repo, admin, "Note", map[string]any{"name": "Confidential"})
	ref := records.Ref{Object: "Note", ID: note.ID}
	sub := browserSubscription(t)
	subscribe := func() {
		t.Helper()
		if err := repo.SubscribePush(ctx, member, sub); err != nil {
			t.Fatal(err)
		}
	}
	subscribe()
	mention := func() {
		t.Helper()
		in := records.CommentInput{ID: records.NewID(), Text: "Private text", Mentions: []string{id}}
		for range 2 {
			if _, err := repo.PostComment(ctx, admin, ref, in); err != nil {
				t.Fatal(err)
			}
		}
	}
	claim := func() jobs.Job {
		t.Helper()
		j, err := queue.Claim(ctx, []string{push.WakeKind}, time.Minute)
		if err != nil || j.SubjectID != id || strings.Contains(string(j.Payload), "Private") || strings.Contains(string(j.Payload), sub.Endpoint) || strings.Contains(string(j.Payload), sub.Keys.Auth) {
			t.Fatal("missing or unsafe push job", err)
		}
		return j
	}
	mention()
	queue, err = repo.service.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	j := claim()
	attempts := 0
	worker := push.Worker{Store: repo, Send: func(ctx context.Context, target push.Target) (int, error) {
		attempts++
		if target.Subscription.Endpoint != sub.Endpoint || target.Subscription.Keys != sub.Keys {
			t.Fatal("wrong recipient")
		}
		return 503, nil
	}}
	if _, err := worker.Run(ctx, j); err == nil || errors.Is(err, jobs.ErrPermanent) || attempts != 1 {
		t.Fatal("provider outage was not retryable", err)
	}
	if err := queue.Fail(ctx, j, 0, false, jobs.Failure{Code: jobs.FailureHandler}); err != nil {
		t.Fatal(err)
	}
	publish(grants[:1])
	retry := claim()
	if retry.ID != j.ID || retry.Attempts != 2 {
		t.Fatal("did not retry original run")
	}
	step, err := worker.Run(ctx, retry)
	if err != nil || !step.Done || step.Processed != 0 || attempts != 1 {
		t.Fatal("delivery after feed access revoked", err)
	}
	if err := queue.Finish(ctx, retry, step); err != nil {
		t.Fatal(err)
	}
	if _, err := queue.Claim(ctx, []string{push.WakeKind}, time.Minute); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal("duplicate delivery", err)
	}
	publish(grants)
	for _, tc := range []struct {
		status    int
		temporary bool
	}{{201, false}, {308, false}, {400, false}, {408, true}, {429, true}, {502, true}} {
		mention()
		job := claim()
		worker.Send = func(context.Context, push.Target) (int, error) { return tc.status, nil }
		step, err := worker.Run(ctx, job)
		switch {
		case tc.status == 201:
			if err != nil || !step.Done || step.Processed != 1 {
				t.Fatal("provider acceptance lost", step, err)
			}
			if err := queue.Finish(ctx, job, step); err != nil {
				t.Fatal(err)
			}
			continue
		case err == nil || errors.Is(err, jobs.ErrPermanent) == tc.temporary:
			t.Fatal("wrong delivery failure classification", tc, err)
		}
		if err := queue.Fail(ctx, job, 0, true, jobs.Failure{Code: jobs.FailurePermanent}); err != nil {
			t.Fatal(err)
		}
	}
	worker.Send = func(context.Context, push.Target) (int, error) { t.Fatal("sent a stale wake-up"); return 0, nil }

	// An existing device remains enabled until its owner opts out. A change
	// suppresses pending jobs and new jobs, without losing the durable inbox.
	mention()
	pending := claim()
	muted, err := accounts.SavePersonal(ctx, member, preferences.Workspace, 0, preferences.Personal{
		Values: preferences.Values{"notifications": json.RawMessage(`{"categories":{"mention":{"popup":true,"push":false}}}`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	skipped, err := worker.Run(ctx, pending)
	if err != nil || !skipped.Done || skipped.Processed != 0 {
		t.Fatal("sent a muted category", skipped, err)
	}
	if err := queue.Finish(ctx, pending, skipped); err != nil {
		t.Fatal(err)
	}
	mention()
	if _, err := queue.Claim(ctx, []string{push.WakeKind}, time.Minute); !errors.Is(err, jobs.ErrEmpty) {
		t.Fatal("enqueued a muted category", err)
	}
	if inbox, err := repo.Notifications(ctx, member, records.Mention, "", 2); err != nil || len(inbox.Items) != 2 || inbox.Unread < 2 {
		t.Fatal("muting push changed the inbox", err)
	}
	if _, err := accounts.SavePersonal(ctx, member, preferences.Workspace, muted.Defaults.Revision, preferences.Personal{
		Revision: muted.Personal.Revision, Values: preferences.Values{},
	}); err != nil {
		t.Fatal(err)
	}
	for _, action := range []string{"read", "dismiss", "unsubscribe"} {
		mention()
		job := claim()
		if action == "unsubscribe" {
			if err := repo.UnsubscribePush(ctx, member, sub.Endpoint); err != nil {
				t.Fatal(err)
			}
		} else {
			inbox, err := repo.Notifications(ctx, member, records.Mention, "", 1)
			if err != nil || len(inbox.Items) != 1 {
				t.Fatal(err)
			}
			if err := repo.AcknowledgeNotification(ctx, member, inbox.Items[0].ID, action == "dismiss"); err != nil {
				t.Fatal(err)
			}
		}
		step, err := worker.Run(ctx, job)
		if err != nil || !step.Done || step.Processed != 0 {
			t.Fatal(action, step, err)
		}
		if err := queue.Finish(ctx, job, step); err != nil {
			t.Fatal(err)
		}
	}
	subscribe()
	mention()
	worker.Send = func(context.Context, push.Target) (int, error) {
		if err := repo.UnsubscribePush(ctx, member, sub.Endpoint); err != nil {
			t.Fatal(err)
		}
		subscribe()
		return 410, nil
	}
	if step, err := worker.Run(ctx, claim()); err != nil || !step.Committed {
		t.Fatal(step, err)
	}
	if enabled, err := repo.PushEnabled(ctx, member, sub.Endpoint); err != nil || !enabled {
		t.Fatal("late response removed replacement", err)
	}
	mention()
	worker.Send = func(context.Context, push.Target) (int, error) { return 404, nil }
	if step, err := worker.Run(ctx, claim()); err != nil || !step.Committed {
		t.Fatal(step, err)
	}
	if enabled, err := repo.PushEnabled(ctx, member, sub.Endpoint); err != nil || enabled {
		t.Fatal("gone endpoint survived", err)
	}
}
