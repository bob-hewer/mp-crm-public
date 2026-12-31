package app

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"io"
	storageadapter "mpcrm/internal/adapters/storage"
	"mpcrm/internal/config"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/iam"
	"net/http"
	"net/http/cookiejar"
	"slices"
	"strings"
	"testing"
	"time"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
)

const systemRoute = "/api/web/admin/configuration/"

func loginAfterTransfer(t *testing.T, target recordHTTPFixture, credentials map[string]string) recordHTTPFixture {
	t.Helper()
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	client := *target.client
	client.Jar = jar
	target.client = &client
	target.csrf = ""
	var session struct{ CSRFToken string }
	target.call("POST", "/api/web/iam/login/challenge", nil, 200, &session)
	target.csrf = session.CSRFToken
	target.call("POST", "/api/web/iam/login", credentials, 200, &session)
	target.csrf = session.CSRFToken
	return target
}

func TestSystemTransferThroughBrowser(t *testing.T) {
	source, target := newRecordTestServer(t), newRecordTestServer(t)
	type obj = map[string]any
	var row records.Row
	source.web.call("POST", source.web.recordsPath("Group"), obj{"values": obj{"name": "Transferred group"}}, 201, &row)
	const meta = "/api/web/admin/metadata"
	var revision struct{ Revision string }
	target.web.call("GET", meta, nil, 200, &revision)
	target.web.call("POST", meta, obj{"revision": revision.Revision, "objects": obj{
		"Dormant": obj{"fields": obj{"budget": obj{"type": "integer"}}},
		"Task":    obj{"fields": obj{"details": obj{"type": "long_text"}}},
	}}, 200, nil)
	var local records.Row
	target.web.call("POST", target.web.recordsPath("Dormant"), obj{"values": obj{"name": "Local only", "budget": 21}}, 201, &local)
	password := rand.Text()
	var pack json.RawMessage
	source.web.call("POST", systemRoute+"export", obj{"mode": "full", "password": password}, 200, &pack)
	for _, secret := range []string{password, source.credentials["login"], row.ID, "Transferred group", "argon2id"} {
		if strings.Contains(string(pack), secret) {
			t.Fatal("system package contains unprotected data")
		}
	}
	body := obj{"package": pack, "password": rand.Text()}
	var failure struct{ Issues []records.FieldError }
	target.web.call("POST", systemRoute+"preview", body, 400, &failure)
	if len(failure.Issues) != 1 || failure.Issues[0].Code != "system_password" {
		t.Fatal("missing archive diagnosis", failure)
	}
	body["password"] = password
	var review transfer.NativeReview
	target.web.call("POST", systemRoute+"preview", body, 200, &review)
	if len(review.Digest) != 64 {
		t.Fatal("missing confirmation")
	}
	if review.Losses == nil || !slices.Equal(review.Losses.Objects, []string{"Dormant"}) || !slices.Contains(review.Losses.Fields, "Task.details") || !slices.Equal(review.Losses.Records["Dormant"], []string{local.ID}) || len(review.Losses.Records["Role"]) > 0 {
		t.Fatalf("wrong loss preview: %+v", review.Losses)
	}
	target.web.get("Dormant", local.ID)
	body["digest"] = review.Digest
	var late records.Row
	target.web.call("POST", target.web.recordsPath("Dormant"), obj{"values": obj{"name": "After preview"}}, 201, &late)
	target.web.call("POST", systemRoute+"apply", body, 409, nil)
	target.web.get("Dormant", late.ID)
	delete(body, "digest")
	review = transfer.NativeReview{}
	target.web.call("POST", systemRoute+"preview", body, 200, &review)
	if len(review.Losses.Records["Dormant"]) != 2 {
		t.Fatal("stale preview after rejection")
	}
	body["digest"] = review.Digest
	target.web.call("POST", systemRoute+"apply", body, 200, nil)
	target.web.call("GET", "/api/web/admin/metadata", nil, 401, nil)
	if err := target.store.LoadAccepted(target.ctx); err != nil {
		t.Fatal(err)
	}
	restored := loginAfterTransfer(t, target.web, source.credentials)
	restored.call("GET", "/api/web/admin/metadata", nil, 200, nil)
	restored.call("GET", restored.recordsPath("Dormant")+"/schema", nil, 404, nil)
	delete(body, "digest")
	review = transfer.NativeReview{}
	restored.call("POST", systemRoute+"preview", body, 200, &review)
	if len(review.Differences) != 0 || len(review.Losses.Records)+len(review.Losses.Objects)+len(review.Losses.Fields) != 0 {
		t.Fatalf("identical package conflicted: %+v %+v", review.Differences, review.Losses)
	}
	if got := restored.get("Group", row.ID); got.Values["name"] != "Transferred group" || got.Version != row.Version {
		t.Fatal("record not restored", got)
	}
}

func systemFileClient(t *testing.T, srv recordTestServer) recordHTTPFixture {
	t.Helper()
	var key [32]byte
	rand.Read(key[:])
	adapters := storage.NewAdapters(&storageadapter.Local{LocalRoot: t.TempDir()})
	store, err := srv.db.OpenFileStore(srv.ctx, key[:], adapters)
	if err != nil {
		t.Fatal(err)
	}
	files := storage.NewService(store, adapters, nil)
	srv.db.SetRestoreFiles(files)
	repo := srv.db.Records(srv.store.Snapshot).WithRolePublication(srv.store.PublishPendingRoles)
	accounts := srv.db.Accounts()
	rand.Read(key[:])
	hooks, err := integrations.NewOutbound(repo, key[:], nil)
	if err != nil {
		t.Fatal(err)
	}
	repo = repo.WithOutgoingRules(hooks).WithWorkflowRequests(integrations.WorkflowRequests{Send: func(context.Context, string, workflows.HTTPPayload) (workflows.HTTPResponse, error) {
		t.Error("webhook ran during restore")
		return workflows.HTTPResponse{}, records.ErrInvalid
	}, Origins: integrations.WorkflowOrigins{"https://tracker.example.com"}})
	sessions := iam.NewSessionManager(srv.db.SessionRepository(), nil, time.Hour, false)
	providers := webProviders(accounts, sessions, srv.store, repo)
	providers.Webhooks = hooks
	server, err := openHTTP(config.Config{HTTPAddress: "127.0.0.1:0", HTTPTrustedOrigin: graphOrigin}, sessions, providers, recordAPI{repository: repo, keys: accounts, snapshot: srv.store.Snapshot, storage: fileAPI(files, repo)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Shutdown(context.Background()) })
	web := srv.web
	web.addr = "http://" + server.Addr().String()
	return loginAfterTransfer(t, web, srv.credentials)
}

func transferSystemFile(t *testing.T, web recordHTTPFixture, method, path, data string, status int) []byte {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), method, web.addr+"/api/web/attachments"+path, strings.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Origin", graphOrigin)
	req.Header.Set("X-CSRF-Token", web.csrf)
	req.Header.Set("Content-Type", "application/octet-stream")
	resp, err := web.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil || resp.StatusCode != status {
		t.Fatal(method, path, err, resp.StatusCode)
	}
	return b
}

func TestSystemTransferAttachments(t *testing.T) {
	type obj = map[string]any
	source, target := newRecordTestServer(t), newRecordTestServer(t)
	web := systemFileClient(t, source)
	var revision struct{ Revision string }
	web.call("GET", "/api/web/admin/metadata", nil, 200, &revision)
	web.call("POST", "/api/web/admin/metadata", obj{"revision": revision.Revision, "objects": obj{"Evidence": obj{"fields": obj{"files": obj{"type": "attachments"}}}}}, 200, nil)
	upload := func(field, data string) storage.Attachment {
		var file storage.Attachment
		b := transferSystemFile(t, web, "POST", "?object=Evidence&name=sample.txt&field="+field, data, 201)
		if err := json.Unmarshal(b, &file); err != nil {
			t.Fatal(err)
		}
		return file
	}
	file := upload("files", "private copy")
	path := web.recordsPath("Evidence")
	var row records.Row
	web.call("POST", path, obj{"values": obj{"name": "Evidence", "files": []string{file.ID}}}, 201, &row)
	comment := upload("$comment&recordId="+row.ID, "attached to a comment")
	thread := path + "/" + row.ID + "/comments"
	commentID := records.NewID()
	web.call("POST", thread, obj{"id": commentID, "attachments": []string{comment.ID}}, 201, nil)
	password := rand.Text()
	var pack json.RawMessage
	web.call("POST", systemRoute+"export", obj{"mode": "full", "password": password}, 200, &pack)
	body := obj{"package": pack, "password": password}
	var failure struct{ Issues []records.FieldError }
	target.web.call("POST", systemRoute+"preview", body, 400, &failure)
	if len(failure.Issues) != 1 || failure.Issues[0].Code != "system_attachment" {
		t.Fatal(failure)
	}
	destination := systemFileClient(t, target)
	var review transfer.NativeReview
	destination.call("POST", systemRoute+"preview", body, 200, &review)
	body["digest"] = review.Digest
	// Failure after both files reached the provider must roll back IAM,
	// model and bindings. A new preview can safely retry the same package.
	if _, err := target.pool.Exec(target.ctx, "ALTER TABLE mpcrm_records.uploads ADD CONSTRAINT reject_system_file CHECK (bound_to IS NULL)"); err != nil {
		t.Fatal(err)
	}
	destination.call("POST", systemRoute+"apply", body, 400, nil)
	destination.call("GET", path+"/schema", nil, 404, nil)
	if _, err := target.pool.Exec(target.ctx, "ALTER TABLE mpcrm_records.uploads DROP CONSTRAINT reject_system_file"); err != nil {
		t.Fatal(err)
	}
	delete(body, "digest")
	destination.call("POST", systemRoute+"preview", body, 200, &review)
	body["digest"] = review.Digest
	destination.call("POST", systemRoute+"apply", body, 200, nil)
	restored := loginAfterTransfer(t, destination, source.credentials)
	restored.get("Evidence", row.ID)
	var page records.CommentPage
	restored.call("GET", thread, nil, 200, &page)
	if len(page.Items) != 1 || page.Items[0].ID != commentID || !slices.Equal(page.Items[0].Attachments, []string{comment.ID}) {
		t.Fatal(page)
	}
	for id, want := range map[string]string{file.ID: "private copy", comment.ID: "attached to a comment"} {
		if string(transferSystemFile(t, restored, "GET", "/"+id, "", 200)) != want {
			t.Fatal("wrong attachment", id)
		}
	}
	delete(body, "digest")
	review = transfer.NativeReview{}
	restored.call("POST", systemRoute+"preview", body, 200, &review)
	if len(review.Differences) > 0 {
		t.Fatal(review.Differences)
	}
}

func TestSystemTransferWebhooks(t *testing.T) {
	type obj = map[string]any
	source, target := newRecordTestServer(t), newRecordTestServer(t)
	web, destination := systemFileClient(t, source), systemFileClient(t, target)
	const manager = "/api/web/admin/metadata"
	var revision struct{ Revision string }
	web.call("GET", manager, nil, 200, &revision)
	web.call("POST", manager, obj{"revision": revision.Revision, "objects": obj{"JobSample": obj{"fields": obj{"cost": obj{"type": "integer"}}}}}, 200, nil)
	const root = "/api/web/admin/outgoing"
	var rule integrations.OutgoingRule
	web.call("POST", root, obj{
		"label": "Post on create", "active": true, "object": "JobSample", "scope": "record", "trigger": obj{"events": []string{"create"}},
		"http": obj{"origin": "https://tracker.example.com", "method": "POST", "url": obj{"literal": "/private-target"}, "bodyMode": "fields", "bodyFields": []string{"name"}},
	}, 201, &rule)
	password := rand.Text()
	var pack json.RawMessage
	web.call("POST", systemRoute+"export", obj{"mode": "full", "password": password}, 200, &pack)
	body := obj{"package": pack, "password": password}
	var review transfer.NativeReview
	destination.call("POST", systemRoute+"preview", body, 200, &review)
	body["digest"] = review.Digest
	destination.call("POST", systemRoute+"apply", body, 200, nil)
	restored := loginAfterTransfer(t, destination, source.credentials)
	var result integrations.OutgoingRule
	restored.call("GET", root+"/"+rule.ID, nil, 200, &result)
	if !result.KeepURL || !result.Active || result.ActiveVersion != 1 || result.Label != "Post on create" {
		t.Fatalf("missing version or protected URL: %+v", result.RuleSettings)
	}
	var history struct{ Items []integrations.Delivery }
	restored.call("GET", root+"/"+rule.ID+"/history", nil, 200, &history)
	if len(history.Items) > 0 {
		t.Fatal("unexpected webhook delivery")
	}
}
