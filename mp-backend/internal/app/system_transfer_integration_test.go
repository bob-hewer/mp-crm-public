package app

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"io"
	storageadapter "mpcrm/internal/adapters/storage"
	"mpcrm/internal/config"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/metadata"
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
	web, _ := systemClientWithStorage(t, srv)
	return web
}

func systemClientWithStorage(t *testing.T, srv recordTestServer) (recordHTTPFixture, *storage.Service) {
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
	return loginAfterTransfer(t, web, srv.credentials), files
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
	web.call("POST", "/api/web/admin/metadata", obj{"revision": revision.Revision, "objects": obj{"Evidence": obj{"fields": obj{"files": obj{"type": "attachments"}, "body": obj{"type": "rich_text"}}}}}, 200, nil)
	upload := func(field, data string) storage.Attachment {
		var file storage.Attachment
		b := transferSystemFile(t, web, "POST", "?object=Evidence&name=sample.txt&field="+field, data, 201)
		if err := json.Unmarshal(b, &file); err != nil {
			t.Fatal(err)
		}
		return file
	}
	file := upload("files", "private copy")
	inline := upload("body", "media bytes")
	media := obj{"type": "media", "attrs": obj{"kind": "video", "fileId": inline.ID}}
	doc := obj{"schemaVersion": 1, "doc": obj{"type": "doc", "content": []obj{media, media}}}
	path := web.recordsPath("Evidence")
	var row records.Row
	web.call("POST", path, obj{"values": obj{"name": "Evidence", "files": []string{file.ID}, "body": doc}}, 201, &row)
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
	destination, files := systemClientWithStorage(t, target)
	target.db.SetRestoreFiles(files.WithUploadLimit(3))
	destination.call("POST", systemRoute+"preview", body, 400, &failure)
	if len(failure.Issues) != 1 || failure.Issues[0].Code != "system_file_size" || failure.Issues[0].Params["uploadLimit"] != float64(3) {
		t.Fatal(failure)
	}
	target.db.SetRestoreFiles(files)
	var review transfer.NativeReview
	destination.call("POST", systemRoute+"preview", body, 200, &review)
	body["digest"] = review.Digest
	// Failure after all files reached the provider must roll back IAM,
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
	restoredRow := restored.get("Evidence", row.ID)
	before, _ := json.Marshal(doc)
	after, _ := json.Marshal(restoredRow.Values["body"])
	if string(before) != string(after) {
		t.Fatalf("document claims changed during restore: %s", after)
	}
	var page records.CommentPage
	restored.call("GET", thread, nil, 200, &page)
	if len(page.Items) != 1 || page.Items[0].ID != commentID || !slices.Equal(page.Items[0].Attachments, []string{comment.ID}) {
		t.Fatal(page)
	}
	for id, want := range map[string]string{file.ID: "private copy", inline.ID: "media bytes", comment.ID: "attached to a comment"} {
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
	// Apply performs a transactional preflight and then stages the package.
	// A local attachment retained by the review never becomes package input.
	web = restored
	added := upload("$comment&recordId="+row.ID, "local discussion")
	web.call("POST", thread, obj{"id": records.NewID(), "attachments": []string{added.ID}}, 201, nil)
	web.call("POST", systemRoute+"preview", body, 200, &review)
	if !slices.Equal(review.Losses.Records["Evidence"], []string{row.ID}) {
		t.Fatal("missing discussion warning", review.Losses)
	}
	newFile := upload("files&recordId="+row.ID, "new version")
	web.call("PATCH", path+"/"+row.ID, obj{"version": row.Version, "values": obj{"name": "Changed", "files": []string{newFile.ID}}}, 200, nil)
	extra := upload("files", "retained locally")
	var local records.Row
	web.call("POST", path, obj{"values": obj{"name": "Local evidence", "files": []string{extra.ID}}}, 201, &local)
	body["choices"] = obj{"/objects/Evidence/records/" + local.ID: "keep", "/objects/Evidence/records/" + row.ID + "/settings/comments": "keep", "/objects/Evidence/records/" + row.ID + "/fields/files": "keep"}
	review = transfer.NativeReview{}
	web.call("POST", systemRoute+"preview", body, 200, &review)
	if !slices.Equal(review.Losses.Records["Evidence"], []string{row.ID}) {
		t.Fatal("kept row reported as lost")
	}
	body["digest"] = review.Digest
	web.call("POST", systemRoute+"apply", body, 200, nil)
	web = loginAfterTransfer(t, web, source.credentials)
	web.get("Evidence", local.ID)
	if got := web.get("Evidence", row.ID); got.Values["name"] != "Evidence" || string(transferSystemFile(t, web, "GET", "/"+newFile.ID, "", 200)) != "new version" {
		t.Fatal("lost file after retaining only its field")
	}
	web.call("GET", thread, nil, 200, &page)
	if len(page.Items) != 2 || string(transferSystemFile(t, web, "GET", "/"+added.ID, "", 200)) != "local discussion" {
		t.Fatal("lost retained discussion")
	}
	if string(transferSystemFile(t, web, "GET", "/"+extra.ID, "", 200)) != "retained locally" {
		t.Fatal("lost retained file")
	}
}

func TestSystemTransferArchivedFile(t *testing.T) {
	type obj = map[string]any
	source, target := newRecordTestServer(t), newRecordTestServer(t)
	web := systemFileClient(t, source)
	publish := func(server recordTestServer, archived bool) {
		web.call("POST", "/api/web/admin/metadata", obj{"revision": server.store.Snapshot().Digest(), "objects": obj{"Evidence": obj{"fields": obj{"files": obj{"type": "attachments", "settings": obj{"archived": archived}}}}}}, 200, nil)
	}
	publish(source, false)
	var file storage.Attachment
	if err := json.Unmarshal(transferSystemFile(t, web, "POST", "?object=Evidence&name=sample.txt&field=files", "archived copy", 201), &file); err != nil {
		t.Fatal(err)
	}
	web.call("POST", web.recordsPath("Evidence"), obj{"values": obj{"name": "Evidence", "files": []string{file.ID}}}, 201, nil)
	publish(source, true)
	password := rand.Text()
	var pack json.RawMessage
	web.call("POST", systemRoute+"export", obj{"mode": "full", "password": password}, 200, &pack)
	web = systemFileClient(t, target)
	body := obj{"package": pack, "password": password}
	var review transfer.NativeReview
	web.call("POST", systemRoute+"preview", body, 200, &review)
	body["digest"] = review.Digest
	web.call("POST", systemRoute+"apply", body, 200, nil)
	web = loginAfterTransfer(t, web, source.credentials)
	if err := target.store.LoadAccepted(target.ctx); err != nil {
		t.Fatal(err)
	}
	publish(target, false)
	if string(transferSystemFile(t, web, "GET", "/"+file.ID, "", 200)) != "archived copy" {
		t.Fatal("lost archived file")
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

func TestSystemTransferChoices(t *testing.T) {
	type obj = map[string]any
	srv := newRecordTestServer(t)
	web := srv.web
	const manager = "/api/web/admin/metadata"
	const object = "Offer"
	setDefinition := func(title string) {
		t.Helper()
		var current struct{ Revision string }
		web.call("GET", manager, nil, 200, &current)
		web.call("POST", manager, obj{"revision": current.Revision, "objects": obj{object: obj{"settings": obj{"titleField": title}, "fields": obj{"price": obj{"type": "integer"}, "code": obj{"type": "short_text"}}}}}, 200, nil)
	}
	setDefinition("name")
	var seller records.Row
	web.call("POST", web.recordsPath("Role"), obj{"values": obj{"key": "seller", "name": "Seller"}}, 201, &seller)
	web.grantRole("seller", nil, map[string][]string{object: {"read", "update"}})
	var row records.Row
	web.call("POST", web.recordsPath(object), obj{"values": obj{"name": "Initial", "price": 12, "code": "Offer 1"}}, 201, &row)
	password := rand.Text()
	var pack json.RawMessage
	web.call("POST", systemRoute+"export", obj{"mode": "full", "password": password}, 200, &pack)
	setDefinition("code")
	web.grantRole("seller", func(d *metadata.RoleTemplate) { d.Admin["crm"]["read"] = true }, map[string][]string{object: {"read"}})
	web.call("PATCH", web.recordsPath(object)+"/"+row.ID, obj{"version": row.Version, "values": obj{"name": "Local", "price": 33}}, 200, nil)
	root := "/objects/" + object
	record := root + "/records/" + row.ID
	body := obj{"package": pack, "password": password, "choices": obj{root: "keep", "/roles/" + seller.ID: "keep", root + "/permissions": "replace", record + "/fields/price": "replace", "/objects/Stale": "keep"}}
	var review transfer.NativeReview
	web.call("POST", systemRoute+"preview", body, 200, &review)
	if len(review.Differences) == 0 || !slices.Equal(review.Losses.Records[object], []string{row.ID}) {
		t.Fatal("missing effective decisions", review.Differences)
	}
	body["digest"] = review.Digest
	web.call("POST", systemRoute+"apply", body, 200, nil)
	restored := srv.login(t)
	var role metadata.RoleInspection
	restored.call("GET", "/api/web/admin/acl/roles/seller", nil, 200, &role)
	if !role.Definition.Admin["crm"]["read"] || len(role.Policies[object].Grants) != 1 {
		t.Fatal("role choices lost", role.Policies[object].Grants)
	}
	got := restored.get(object, row.ID)
	if got.Values["name"] != "Local" || got.Values["price"] != float64(12) {
		t.Fatal("wrong inherited record decision", got)
	}
	var definitions transfer.Package
	restored.call("POST", systemRoute+"export", obj{"objects": []string{object}, "sourceOnly": true}, 200, &definitions)
	var definition struct{ Settings struct{ TitleField string } }
	if json.Unmarshal(definitions.Objects[object], &definition) != nil || definition.Settings.TitleField != "code" {
		t.Fatal("lost local title", definition)
	}
}

func TestSystemTransferAccess(t *testing.T) {
	type obj = map[string]any
	source, target := newRecordTestServer(t), newRecordTestServer(t)
	web := source.web
	const manager = "/api/web/admin/metadata"
	const object = "Contract"
	var current struct{ Revision string }
	web.call("GET", manager, nil, 200, &current)
	web.call("POST", manager, obj{"revision": current.Revision, "objects": obj{object: obj{"fields": obj{"details": obj{"type": "long_text"}}}}}, 200, nil)
	var user struct{ SubjectID string }
	web.call("GET", "/api/web/iam/session", nil, 200, &user)
	memberLogin := map[string]string{"login": "auditor@example.com", "password": rand.Text()}
	key, err := source.db.Accounts().IssueInvitation(source.ctx, iam.Principal{SubjectID: user.SubjectID}, memberLogin["login"], time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	guest := web
	client := *web.client
	client.Jar, _ = cookiejar.New(nil)
	guest.client = &client
	guest.csrf = ""
	guest.call("POST", "/api/web/iam/register", obj{"login": memberLogin["login"], "password": memberLogin["password"], "invitationKey": key}, 201, nil)
	guest = loginAfterTransfer(t, guest, memberLogin)
	guest.call("GET", "/api/web/iam/session", nil, 200, &user)
	guest.call("PUT", "/api/web/theme/preferences", obj{"themeRevision": 0, "revision": 0, "values": obj{"mode": "dark"}}, 200, nil)
	public, apiKey := web.issueRecordKey()
	var role, contract records.Row
	web.call("POST", web.recordsPath("Role"), obj{"values": obj{"key": "inspector", "name": "Inspector", "users": []obj{{"id": user.SubjectID}, {"id": apiKey.UserID}}}}, 201, &role)
	web.grantRole("inspector", func(d *metadata.RoleTemplate) { d.Admin["crm"]["read"] = true }, map[string][]string{object: {"read"}})
	web.call("POST", web.recordsPath(object), obj{"values": obj{"name": "Reviewed", "details": "Retained"}}, 201, &contract)
	verify := func(reader recordHTTPFixture) {
		t.Helper()
		if reader.get(object, contract.ID).Values["details"] != "Retained" {
			t.Fatal("lost role access")
		}
		reader.call("PATCH", reader.recordsPath(object)+"/"+contract.ID, obj{"version": contract.Version, "values": obj{"name": "Unauthorized"}}, 403, nil)
	}
	verify(public)
	verify(guest)
	const flow = "/api/web/admin/workflows/reviewContract"
	definition := obj{"object": object, "label": "Review", "scope": "object", "placements": []string{"button"}, "start": "done", "nodes": obj{"done": obj{"kind": "end"}}}
	web.call("PUT", flow, obj{"revision": 0, "definition": definition}, 200, nil)
	var published struct{ Revision, Published int64 }
	web.call("POST", flow+"/publish", obj{"revision": 1, "active": true}, 200, &published)
	web.call("GET", flow, nil, 200, &published)
	definition["label"] = "Draft"
	web.call("PUT", flow, obj{"revision": published.Revision, "definition": definition}, 200, nil)
	for _, host := range []recordTestServer{source, target} {
		if _, err := host.pool.Exec(host.ctx, `INSERT INTO mpcrm_jobs.jobs(group_id,kind,subject_id,dedup_key,payload,state,token,lease_until,queue_id)
	SELECT group_id,'replay_cleanup','','active','{}','running','maintenance',clock_timestamp()+interval '10 minutes',id FROM mpcrm_jobs.queues WHERE group_id='bulk' LIMIT 1`); err != nil {
			t.Fatal(err)
		}
	}
	password := rand.Text()
	var pack json.RawMessage
	web.call("POST", systemRoute+"export", obj{"mode": "full", "password": password}, 200, &pack)
	body := obj{"package": pack, "password": password}
	var review transfer.NativeReview
	target.web.call("POST", systemRoute+"preview", body, 200, &review)
	if len(review.Differences) != 0 || review.Losses == nil || len(review.Losses.Objects)+len(review.Losses.Fields)+len(review.Losses.Records) != 0 {
		t.Fatalf("unexpected destructive confirmation on clean setup: %+v and %d differences", review.Losses, len(review.Differences))
	}
	target.web.call("PUT", "/api/web/theme/preferences", obj{"themeRevision": 0, "revision": 0, "values": obj{"mode": "dark"}}, 200, nil)
	review = transfer.NativeReview{}
	target.web.call("POST", systemRoute+"preview", body, 200, &review)
	if len(review.Losses.Records["User"]) != 1 {
		t.Fatal("configuration of the only administrator was ignored")
	}
	body["digest"] = review.Digest
	target.web.call("POST", systemRoute+"apply", body, 200, nil)
	if err := target.store.LoadAccepted(target.ctx); err != nil {
		t.Fatal(err)
	}
	var active bool
	if err := target.pool.QueryRow(target.ctx, `SELECT EXISTS (SELECT FROM mpcrm_jobs.jobs WHERE token='maintenance')`).Scan(&active); err != nil || !active {
		t.Fatal("host maintenance lost", err)
	}
	admin := loginAfterTransfer(t, target.web, source.credentials)
	var draft struct {
		Published  int64
		Definition struct{ Label string }
	}
	admin.call("GET", flow, nil, 200, &draft)
	if draft.Published == 0 || draft.Published != published.Published || draft.Definition.Label != "Draft" {
		t.Fatal("lost workflow version", draft)
	}
	member := loginAfterTransfer(t, target.web, memberLogin)
	public.addr = target.web.addr
	verify(public)
	verify(member)
	var theme struct {
		Personal struct{ Values map[string]any }
	}
	member.call("GET", "/api/web/theme", nil, 200, &theme)
	if theme.Personal.Values["mode"] != "dark" {
		t.Fatal("lost personal preferences")
	}
}

func TestSystemTransferPersonalSettings(t *testing.T) {
	type obj = map[string]any
	srv := newRecordTestServer(t)
	web := srv.web
	web.call("POST", web.recordsPath("Group"), obj{"values": obj{"name": "Existing"}}, 201, nil)
	var user struct{ SubjectID string }
	web.call("GET", "/api/web/iam/session", nil, 200, &user)
	password := rand.Text()
	var pack json.RawMessage
	web.call("POST", systemRoute+"export", obj{"mode": "full", "password": password}, 200, &pack)
	web.call("PUT", "/api/web/theme/preferences", obj{"themeRevision": 0, "revision": 0, "values": obj{"mode": "dark"}}, 200, nil)
	body := obj{"package": pack, "password": password}
	var review transfer.NativeReview
	web.call("POST", systemRoute+"preview", body, 200, &review)
	if len(review.Differences) != 1 || review.Differences[0].Path != "/objects/User" || len(review.Differences[0].Children) != 1 {
		t.Fatal("missing personal setting warning", review.Differences)
	}
	check := func() {
		t.Helper()
		var theme struct {
			Personal struct{ Values map[string]any }
		}
		web.call("GET", "/api/web/theme", nil, 200, &theme)
		if theme.Personal.Values["mode"] != "dark" {
			t.Fatal("lost personal preference")
		}
	}
	check()
	owner := review.Differences[0].Children[0]
	if owner.Path != "/objects/User/records/"+user.SubjectID || len(owner.Children) != 1 {
		t.Fatal("missing setting choice", owner)
	}
	body["choices"] = obj{owner.Children[0].Path: "keep"}
	web.call("POST", systemRoute+"preview", body, 200, &review)
	body["digest"] = review.Digest
	web.call("POST", systemRoute+"apply", body, 200, nil)
	web = srv.login(t)
	check()
}

func TestSystemTransferSavedViews(t *testing.T) {
	type obj = map[string]any
	srv := newRecordTestServer(t)
	web := srv.web
	path := web.recordsPath("Group")
	web.call("POST", path, obj{"values": obj{"name": "Existing"}}, 201, nil)
	password := rand.Text()
	var pack json.RawMessage
	web.call("POST", systemRoute+"export", obj{"mode": "full", "password": password}, 200, &pack)
	var view struct{ ID string }
	web.call("POST", path+"/views", obj{"scope": "personal", "name": "Mine", "columns": []obj{{"field": "name", "width": 240}}}, 201, &view)
	web.call("PUT", path+"/views/preferences", obj{"version": 0, "favorites": []string{view.ID}, "defaultId": view.ID}, 200, nil)
	body := obj{"package": pack, "password": password}
	var review transfer.NativeReview
	web.call("POST", systemRoute+"preview", body, 200, &review)
	if len(review.Differences) != 1 || review.Differences[0].Path != "/objects/Group" {
		t.Fatal("missing view warning", review.Differences)
	}
	body["choices"] = obj{"/objects/Group": "keep"}
	web.call("POST", systemRoute+"preview", body, 200, &review)
	body["digest"] = review.Digest
	web.call("POST", systemRoute+"apply", body, 200, nil)
	web = srv.login(t)
	var views records.ViewList
	web.call("GET", path+"/views", nil, 200, &views)
	if len(views.Items) != 1 || views.Preferences.DefaultID != view.ID {
		t.Fatal("lost personal view", views)
	}
}

func TestSystemTransferRecomputesMergedRows(t *testing.T) {
	type obj = map[string]any
	srv := newRecordTestServer(t)
	web := srv.web
	var current struct{ Revision string }
	web.call("GET", "/api/web/admin/metadata", nil, 200, &current)
	web.call("POST", "/api/web/admin/metadata", obj{"revision": current.Revision, "objects": obj{"Offer": obj{"fields": obj{
		"qty": obj{"type": "integer"}, "price": obj{"type": "decimal"},
		"total": obj{"type": "expression", "settings": obj{"materialized": true, "expressionTemplate": obj{"source": "{qty} * {price}"}}},
	}}}}, 200, nil)
	var row records.Row
	path := web.recordsPath("Offer")
	web.call("POST", path, obj{"values": obj{"name": "Existing", "qty": 2, "price": "4"}}, 201, &row)
	password := rand.Text()
	var pack json.RawMessage
	web.call("POST", systemRoute+"export", obj{"mode": "full", "password": password}, 200, &pack)
	web.call("PATCH", path+"/"+row.ID, obj{"version": row.Version, "values": obj{"qty": 3, "price": "5"}}, 200, nil)
	body := obj{"package": pack, "password": password, "choices": obj{"/objects/Offer/records/" + row.ID + "/fields/qty": "keep"}}
	var review transfer.NativeReview
	web.call("POST", systemRoute+"preview", body, 200, &review)
	body["digest"] = review.Digest
	web.call("POST", systemRoute+"apply", body, 200, nil)
	if got := srv.login(t).get("Offer", row.ID); got.Values["total"] != "12" {
		t.Fatal("stale calculation", got.Values)
	}
}

func TestSystemTransferSchemaHistory(t *testing.T) {
	type obj = map[string]any
	srv, target := newRecordTestServer(t), newRecordTestServer(t)
	web := srv.web
	const manager = "/api/web/admin/metadata"
	formula := func(source string) obj {
		return obj{"type": "expression", "settings": obj{"materialized": true, "expressionTemplate": obj{"source": source}}}
	}
	fields := obj{"total": formula("1 + 2"), "previous": obj{"type": "integer"}}
	body := obj{"revision": srv.store.Snapshot().Digest(), "objects": obj{"Offer": obj{"fields": fields}}}
	web.call("POST", manager, body, 200, nil)
	var row records.Row
	web.call("POST", web.recordsPath("Offer"), obj{"values": obj{"name": "First"}}, 201, &row)
	fields["total"] = formula("Sum {{ 1 + 2 }}")
	fields["previous"] = obj{"type": "integer", "settings": obj{"archived": true}}
	body["revision"] = srv.store.Snapshot().Digest()
	body["retypes"] = []metadata.RetypeConfirmation{{Object: "Offer", Field: "total", From: "decimal", To: "text", Irreversible: true}}
	web.call("POST", manager, body, 200, nil)
	if _, err := srv.store.Purge(srv.ctx, srv.store.Snapshot().Digest(), metadata.PurgeTarget{Object: "Offer", Field: "previous"}, true); err != nil {
		t.Fatal(err)
	}
	password := rand.Text()
	var pack json.RawMessage
	web.call("POST", systemRoute+"export", obj{"mode": "full", "password": password}, 200, &pack)
	body = obj{"package": pack, "password": password}
	var review transfer.NativeReview
	target.web.call("POST", systemRoute+"preview", body, 200, &review)
	body["digest"] = review.Digest
	target.web.call("POST", systemRoute+"apply", body, 200, nil)
	if err := target.store.LoadAccepted(target.ctx); err != nil {
		t.Fatal(err)
	}
	var retained bool
	if err := target.pool.QueryRow(target.ctx, `SELECT EXISTS (SELECT FROM mpcrm_data.obj_offer o, jsonb_each(to_jsonb(o)) WHERE key LIKE 'archive_%' AND value='3'::jsonb)`).Scan(&retained); err != nil || !retained {
		t.Fatal("lost archive", err)
	}
	restored := loginAfterTransfer(t, target.web, srv.credentials)
	fields["previous"] = obj{"type": "integer"}
	restored.call("POST", manager, obj{"revision": target.store.Snapshot().Digest(), "objects": obj{"Offer": obj{"fields": fields}}}, 400, nil)
}

func TestSystemTransferRetainsLocalReservation(t *testing.T) {
	type obj = map[string]any
	srv := newRecordTestServer(t)
	web := srv.web
	const manager = "/api/web/admin/metadata"
	fields := obj{"qty": obj{"type": "integer"}}
	publish := func(status int) {
		web.call("POST", manager, obj{"revision": srv.store.Snapshot().Digest(), "objects": obj{"Offer": obj{"fields": fields}}}, status, nil)
	}
	publish(200)
	password := rand.Text()
	var pack json.RawMessage
	web.call("POST", systemRoute+"export", obj{"mode": "full", "password": password}, 200, &pack)
	fields["previous"] = obj{"type": "integer"}
	publish(200)
	fields["previous"] = obj{"type": "integer", "settings": obj{"archived": true}}
	publish(200)
	if _, err := srv.store.Purge(srv.ctx, srv.store.Snapshot().Digest(), metadata.PurgeTarget{Object: "Offer", Field: "previous"}, true); err != nil {
		t.Fatal(err)
	}
	body := obj{"package": pack, "password": password}
	var review transfer.NativeReview
	web.call("POST", systemRoute+"preview", body, 200, &review)
	if !slices.Contains(review.Losses.Fields, "Offer.previous") {
		t.Fatal("missing reservation warning", review.Losses)
	}
	body["choices"] = obj{"/objects/Offer": "keep"}
	review = transfer.NativeReview{}
	web.call("POST", systemRoute+"preview", body, 200, &review)
	if len(review.Losses.Fields) != 0 {
		t.Fatal(review.Losses)
	}
	body["digest"] = review.Digest
	web.call("POST", systemRoute+"apply", body, 200, nil)
	web = loginAfterTransfer(t, web, srv.credentials)
	if err := srv.store.LoadAccepted(srv.ctx); err != nil {
		t.Fatal(err)
	}
	fields["previous"] = obj{"type": "integer"}
	publish(400)
}

func TestSystemTransferDifferentRoleIdentities(t *testing.T) {
	type obj = map[string]any
	source, target := newRecordTestServer(t), newRecordTestServer(t)
	add := func(web recordHTTPFixture, key, title string) string {
		var row records.Row
		web.call("POST", web.recordsPath("Role"), obj{"values": obj{"name": title, "key": key}}, 201, &row)
		web.grantRole(key, nil, map[string][]string{"Group": {"read"}})
		return row.ID
	}
	seller := add(target.web, "seller", "Local")
	add(source.web, "seller", "Remote")
	first := add(source.web, "director", "Director")
	second := add(source.web, "consultant", "Consultant")
	password := rand.Text()
	var pack json.RawMessage
	source.web.call("POST", systemRoute+"export", obj{"mode": "full", "password": password}, 200, &pack)
	body := obj{"package": pack, "password": password}
	var review transfer.NativeReview
	target.web.call("POST", systemRoute+"preview", body, 200, &review)
	for _, id := range []string{seller, first, second} {
		if !slices.ContainsFunc(review.Differences, func(d transfer.Difference) bool { return d.Path == "/roles/"+id }) {
			t.Fatal("missing role identity", id, review.Differences)
		}
	}
	body["choices"] = obj{"/roles/" + seller: "keep"}
	target.web.call("POST", systemRoute+"preview", body, 200, &review)
	body["digest"] = review.Digest
	target.web.call("POST", systemRoute+"apply", body, 200, nil)
	restored := loginAfterTransfer(t, target.web, source.credentials)
	if restored.get("Role", seller).Values["name"] != "Local" {
		t.Fatal("lost local role")
	}
}

func TestSystemTransferTimers(t *testing.T) {
	type obj = map[string]any
	source, target := newRecordTestServer(t), newRecordTestServer(t)
	web := source.web
	var user struct{ SubjectID string }
	web.call("GET", "/api/web/iam/session", nil, 200, &user)
	start := time.Now().UTC().Add(48 * time.Hour).Format(time.RFC3339)
	web.call("POST", web.recordsPath("Task"), obj{"values": obj{"name": "Reminder", "start": start, "assigneeId": user.SubjectID, "reminderMinutes": 5, "repeat": "day", "repeatZone": "UTC"}}, 201, nil)
	const flow = "/api/web/admin/workflows/notice"
	definition := obj{"object": "Group", "label": "Notice", "scope": "object", "placements": []string{"button"}, "start": "done", "nodes": obj{"done": obj{"kind": "end"}}}
	web.call("PUT", flow, obj{"revision": 0, "definition": definition}, 200, nil)
	web.call("POST", flow+"/publish", obj{"revision": 1, "active": true}, 200, nil)
	launcher := web
	launcher.idempotencyKey = "timer-1"
	launcher.call("POST", "/api/web/actions/notice/run", obj{"values": obj{}}, 202, nil)
	check := func(s recordTestServer) {
		t.Helper()
		var tasks, flows int
		if err := s.pool.QueryRow(s.ctx, `SELECT count(*) FILTER(WHERE kind='task_timer'), count(*) FILTER(WHERE kind='workflow_step') FROM mpcrm_jobs.jobs WHERE state='queued' AND subject_id=$1`, user.SubjectID).Scan(&tasks, &flows); err != nil || tasks != 2 || flows != 1 {
			t.Fatal("wrong timer count", tasks, flows, err)
		}
	}
	check(source)
	password := rand.Text()
	var pack json.RawMessage
	web.call("POST", systemRoute+"export", obj{"mode": "full", "password": password}, 200, &pack)
	client := target.web
	for range 2 {
		body := obj{"package": pack, "password": password}
		var review transfer.NativeReview
		client.call("POST", systemRoute+"preview", body, 200, &review)
		body["digest"] = review.Digest
		client.call("POST", systemRoute+"apply", body, 200, nil)
		check(target)
		client = loginAfterTransfer(t, client, source.credentials)
	}
}

func TestSystemTransferRejectsMixedSchedule(t *testing.T) {
	type obj = map[string]any
	srv := newRecordTestServer(t)
	web := srv.web
	var user struct{ SubjectID string }
	web.call("GET", "/api/web/iam/session", nil, 200, &user)
	start := time.Now().UTC().Truncate(time.Second).Add(48 * time.Hour)
	var task records.Row
	web.call("POST", web.recordsPath("Task"), obj{"values": obj{"name": "Reminder", "start": start, "assigneeId": user.SubjectID, "reminderMinutes": 5}}, 201, &task)
	password := rand.Text()
	var pack json.RawMessage
	web.call("POST", systemRoute+"export", obj{"mode": "full", "password": password}, 200, &pack)
	later := start.Add(3 * time.Hour)
	web.call("PATCH", web.recordsPath("Task")+"/"+task.ID, obj{"version": task.Version, "values": obj{"start": later}}, 200, nil)
	root := "/objects/Task/records/" + task.ID
	body := obj{"package": pack, "password": password, "choices": obj{root + "/fields/start": "keep"}}
	var failure struct{ Issues []records.FieldError }
	web.call("POST", systemRoute+"preview", body, 400, &failure)
	if len(failure.Issues) != 1 || failure.Issues[0].Code != "system_schedule" {
		t.Fatal(failure)
	}
	body["choices"] = obj{root: "keep"}
	var review transfer.NativeReview
	web.call("POST", systemRoute+"preview", body, 200, &review)
	body["digest"] = review.Digest
	web.call("POST", systemRoute+"apply", body, 200, nil)
	var due time.Time
	if err := srv.pool.QueryRow(srv.ctx, "SELECT reminder_at FROM mpcrm_records.task_state WHERE id=$1", task.ID).Scan(&due); err != nil || !due.Equal(later.Add(-5*time.Minute)) {
		t.Fatal(due, err)
	}
}
