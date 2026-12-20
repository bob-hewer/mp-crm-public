package app

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"os"
	"path/filepath"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	storageadapter "mpcrm/internal/adapters/storage"
	"mpcrm/internal/config"
	"mpcrm/internal/core/drafts"
	"mpcrm/internal/core/jobs"
	core "mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/iam"
	"mpcrm/internal/postgres"
	"mpcrm/internal/redis"
	"mpcrm/internal/testutil/draftredis"
	testmetadata "mpcrm/internal/testutil/metadata"
)

// A controlled WebDAV account uses the production configuration and rotation
// rules. Store the bytes on a private disk so an expired password can be
// reproduced without contacting a live account.
type storageAccount struct {
	storageadapter.WebDAV
	disk    storageadapter.Local
	expired atomic.Bool
}

func (a *storageAccount) Probe(ctx context.Context, c storage.Config) error {
	if a.expired.Load() && c.Options["password"] == "initial" {
		return storage.ErrUnavailable
	}
	return a.disk.Probe(ctx, storage.Config{Type: "local", Root: c.Root})
}

func (a *storageAccount) Put(ctx context.Context, c storage.Config, key, src string, limit int64) error {
	if err := a.Probe(ctx, c); err != nil {
		return err
	}
	return a.disk.Put(ctx, storage.Config{Type: "local", Root: c.Root}, key, src, limit)
}

func (a *storageAccount) Get(ctx context.Context, c storage.Config, key, dst string, limit int64) (string, error) {
	if err := a.Probe(ctx, c); err != nil {
		return "", err
	}
	return a.disk.Get(ctx, storage.Config{Type: "local", Root: c.Root}, key, dst, limit)
}

// Exercise a real browser session, issued API key, SQL repository and two
// private directories through the production HTTP listener. Role assignment and
// storage connections use the web API. File grants enter through publication.
func TestStorageAdministratorAndScopedTransfers(t *testing.T) {
	pool := testmetadata.Database(t)
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	conn := pool.Config().ConnConfig
	db, err := postgres.Open(ctx, config.PostgresConfig{User: conn.User, Password: conn.Password, Host: conn.Host, Port: int(conn.Port), Database: conn.Database})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	instance := t.TempDir()
	catalog := databaseCatalogService(instance, filepath.Join(t.TempDir(), "state"), db)
	if err = catalog.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	sessionRepo := db.SessionRepository()
	if err = sessionRepo.Prepare(ctx, true); err != nil {
		t.Fatal(err)
	}
	sessions := iam.NewSessionManager(sessionRepo, nil, time.Hour, false)
	accounts := db.Accounts()
	var secret [32]byte
	rand.Read(secret[:])
	root := t.TempDir()
	remote := &storageAccount{disk: storageadapter.Local{LocalRoot: t.TempDir()}}
	adapters := storage.NewAdapters(&storageadapter.Local{LocalRoot: root}, remote)
	queue, err := db.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	repo, err := db.OpenFileStore(ctx, secret[:], adapters)
	if err != nil {
		t.Fatal(err)
	}
	filesvc := storage.NewService(repo, adapters, nil)
	recordRepo := db.Records(catalog.Snapshot).WithRolePublication(catalog.PublishPendingRoles)
	var forms *drafts.Service
	if os.Getenv("MPCRM_TEST_DRAFT_REDIS_URL") != "" {
		client, namespace := draftredis.Client(t)
		ds := redis.NewDraftStore(client, namespace)
		recordRepo = recordRepo.WithDraftExpiry(ds.DraftExpiry)
		forms = drafts.NewService(ds, recordRepo)
	}
	providers := webProviders(accounts, sessions, catalog, recordRepo)
	providers.Storage = repo.WithCatalog(catalog.Snapshot)
	providers.StorageProbe = filesvc.ProbeConnection
	server, err := openHTTP(config.Config{HTTPAddress: "127.0.0.1:0", HTTPTrustedOrigin: graphOrigin}, sessions, providers, recordAPI{repository: recordRepo, drafts: forms, keys: accounts, snapshot: catalog.Snapshot, storage: fileAPI(filesvc, recordRepo)})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Shutdown(context.Background())
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	web := recordHTTPFixture{T: t, addr: "http://" + server.Addr().String(), client: &http.Client{Jar: jar, Timeout: 10 * time.Second}}
	const connections = "/api/web/admin/storage/connections"
	const binding = "/api/web/admin/storage/assignments/files"
	const keys = "/api/web/admin/api-keys"
	web.call("GET", connections, nil, 401, nil)
	account := map[string]string{"login": "storage-admin@example.com", "password": rand.Text()}
	web.call("POST", "/api/web/iam/register", account, 201, nil)
	var session struct{ CSRFToken string }
	web.call("POST", "/api/web/iam/login/challenge", nil, 200, &session)
	web.csrf = session.CSRFToken
	web.call("POST", "/api/web/iam/login", account, 200, &session)
	web.csrf = session.CSRFToken
	targets := [2]string{}
	for i, dir := range []string{"primary", "replica"} {
		var c storage.Connection
		web.call("POST", connections, map[string]string{"name": dir, "type": "local", "root": dir}, 201, &c)
		if !records.ValidID(c.ID) {
			t.Fatal("connection has no ID")
		}
		targets[i] = c.ID
	}
	var assignments []storage.Assignment
	web.call("GET", "/api/web/admin/storage/assignments", nil, 200, &assignments)
	if len(assignments) != 3 {
		t.Fatal("missing assignments", assignments)
	}
	for _, a := range assignments {
		if a.PrimaryID != "local" || a.ReplicaID != "" {
			t.Fatal("creating a connection changed an assignment", a)
		}
	}
	web.call("PUT", binding, map[string]string{"primaryId": targets[0], "replicaId": targets[1]}, 204, nil)
	for _, id := range targets {
		web.call("DELETE", connections+"/"+id, nil, 409, nil)
	}
	var key iam.RecordKeyGrant
	web.call("POST", keys, map[string]any{"name": "Storage client", "scopes": []string{"records:read", "records:write", "storage:files:read", "storage:files:write", "storage:backups:read", "storage:logs:read", "storage:logs:write"}}, 201, &key)
	if key.Token == "" {
		t.Fatal("did not issue token")
	}
	client := &http.Client{Timeout: 10 * time.Second}
	callTransfer := func(token, method, path string, body []byte, want int) []byte {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, method, web.addr+path, bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+token)
		if method == "POST" {
			req.Header.Set("Content-Type", "application/octet-stream")
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		data, err := io.ReadAll(resp.Body)
		if err != nil || resp.StatusCode != want {
			t.Fatalf("%s %s returned %d, want %d: %s (%v)", method, path, resp.StatusCode, want, data, err)
		}
		return data
	}
	transfer := func(method, path string, body []byte, want int) []byte {
		t.Helper()
		return callTransfer(key.Token, method, path, body, want)
	}
	const files = "/api/v1/storage/files"
	payload := []byte("versioned blob\x00\xff")
	// Even a correctly scoped key has no file permissions before role assignment.
	transfer("POST", files, payload, 403)
	general := web.get("Role", core.GeneralRoleID)
	link := fmt.Sprintf("%s/%s/relations/users/User/%s", web.recordsPath("Role"), general.ID, key.UserID)
	var assigned records.Row
	web.call("PUT", fmt.Sprintf("%s?version=%d", link, general.Version), nil, 200, &assigned)
	var receipt storage.File
	b := transfer("POST", files, payload, 201)
	if err = json.Unmarshal(b, &receipt); err != nil || !records.ValidID(receipt.ID) || receipt.Size != int64(len(payload)) {
		t.Fatalf("unexpected receipt %q: %v", b, err)
	}
	for _, dir := range []string{"primary", "replica"} {
		stored, err := os.ReadFile(filepath.Join(root, dir, "files", receipt.ID))
		if err != nil || !bytes.Equal(stored, payload) {
			t.Fatalf("%s copy differs: %v", dir, err)
		}
	}
	// Image access needs a mutable role. Keep the standard membership for
	// the remaining storage policy checks.
	web.call("DELETE", fmt.Sprintf("%s?version=%d", link, assigned.Version), nil, 204, nil)
	var images records.Row
	web.call("POST", web.recordsPath("Role"), map[string]any{"values": map[string]any{
		"key": "imageReader", "name": "Image reader", "users": []map[string]string{{"id": key.UserID}},
	}}, 201, &images)
	web.grantRole("imageReader", func(def *core.RoleTemplate) {
		def.Admin["crm"]["read"] = true
		def.Files["files"]["read"] = true
	}, nil)
	checkBoundUploads(t, web, receipt.ID, images.ID, transfer, forms != nil, pool)
	web.call("DELETE", fmt.Sprintf("%s/%s/relations/users/User/%s?version=%d", web.recordsPath("Role"), images.ID, key.UserID, images.Version), nil, 204, nil)
	general = web.get("Role", core.GeneralRoleID)
	web.call("PUT", fmt.Sprintf("%s?version=%d", link, general.Version), nil, 200, &assigned)
	// Reading rows alone does not grant their file previews.
	var reader iam.RecordKeyGrant
	web.call("POST", keys, map[string]any{"name": "Records only", "scopes": []string{"records:read"}}, 201, &reader)
	currentRole := web.get("Role", core.GeneralRoleID)
	web.call("PUT", fmt.Sprintf("%s/%s/relations/users/User/%s?version=%d", web.recordsPath("Role"), currentRole.ID, reader.UserID, currentRole.Version), nil, 200, &assigned)
	limited := recordHTTPFixture{T: t, addr: web.addr, key: reader.Token, client: client}
	var page records.QueryPage
	limited.call("POST", limited.recordsPath("Asset")+"/query", map[string]any{"fields": []string{"name"}, "search": "One"}, 200, &page)
	if len(page.Items) != 1 || page.Items[0].Values["name"] != "One" || page.Items[0].Avatar != nil {
		t.Fatal("file read scope required for avatars", page)
	}
	checkKeyUpload(t, recordHTTPFixture{T: t, addr: web.addr, key: key.Token, client: client}, transfer)
	transfer("GET", "/api/v1/storage/backups/"+receipt.ID, nil, 403)
	transfer("GET", "/api/v1/storage/logs/"+receipt.ID, nil, 403)
	// Publish a local backup policy. Access takes effect on the existing key,
	// but it still cannot use the scope it was never issued.
	aclDir := filepath.Join(instance, "acl", "files")
	if err := os.MkdirAll(aclDir, 0700); err != nil {
		t.Fatal(err)
	}
	backupACL := fmt.Sprintf(`{"grants":{"%[1]s/read":{},"%[1]s/create":{}}}`, core.GeneralRoleID)
	if err := os.WriteFile(filepath.Join(aclDir, "backups.json"), []byte(backupACL), 0600); err != nil {
		t.Fatal(err)
	}
	if err := catalog.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	transfer("GET", "/api/v1/storage/backups/"+receipt.ID, nil, 404)
	transfer("POST", "/api/v1/storage/backups", payload, 403)
	// Publish a create-only log grant while keeping the existing backup grant.
	// Use the same physical destination for all purposes to exercise namespace isolation.
	const basePath = "/api/v1/storage/"
	for _, purpose := range []string{"backups", "logs"} {
		web.call("PUT", "/api/web/admin/storage/assignments/"+purpose, map[string]any{"primaryId": targets[0], "replicaId": nil}, 204, nil)
	}
	transfer("POST", basePath+"logs", payload, 403)
	setLogPolicy := func(grant string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(aclDir, "logs.json"), []byte(fmt.Sprintf(`{"grants":{"%s/%s":{}}}`, core.GeneralRoleID, grant)), 0600); err != nil {
			t.Fatal(err)
		}
		if err := catalog.Publish(ctx); err != nil {
			t.Fatal(err)
		}
	}
	setLogPolicy("create")
	// The built-in disk is permanent even when all three purposes have moved.
	web.call("DELETE", connections+"/local", nil, 409, nil)
	var logFile storage.File
	if err := json.Unmarshal(transfer("POST", basePath+"logs", payload, 201), &logFile); err != nil {
		t.Fatal(err)
	}
	transfer("GET", basePath+"logs/"+logFile.ID, nil, 403)
	setLogPolicy("read")
	if got := transfer("GET", basePath+"logs/"+logFile.ID, nil, 200); !bytes.Equal(got, payload) {
		t.Fatal("wrong log bytes")
	}
	transfer("POST", basePath+"logs", payload, 403)
	// A second integration key can write a backup only after the same role assignment.
	var backupKey iam.RecordKeyGrant
	web.call("POST", keys, map[string]any{"name": "Backup client", "scopes": []string{"storage:backups:write", "storage:backups:read"}}, 201, &backupKey)
	callTransfer(backupKey.Token, "POST", basePath+"backups", payload, 403)
	role := web.get("Role", core.GeneralRoleID)
	web.call("PUT", fmt.Sprintf("%s/%s/relations/users/User/%s?version=%d", web.recordsPath("Role"), role.ID, backupKey.UserID, role.Version), nil, 200, &assigned)
	var backupFile storage.File
	if err := json.Unmarshal(callTransfer(backupKey.Token, "POST", basePath+"backups", payload, 201), &backupFile); err != nil {
		t.Fatal(err)
	}
	if got := callTransfer(backupKey.Token, "GET", basePath+"backups/"+backupFile.ID, nil, 200); !bytes.Equal(got, payload) {
		t.Fatal("wrong backup bytes")
	}
	for _, f := range []storage.File{receipt, backupFile, logFile} {
		if got, err := os.ReadFile(filepath.Join(root, "primary", f.Purpose, f.ID)); err != nil || !bytes.Equal(got, payload) {
			t.Fatalf("shared destination, %s: %v", f.Purpose, err)
		}
	}
	transfer("GET", files+"/"+backupFile.ID, nil, 404)
	transfer("GET", basePath+"logs/"+backupFile.ID, nil, 404)
	checkStorageReassignment(t, web, root, targets[0], transfer)
	// Corrupt the former primary and get the old file through the original replica.
	// Neither of the new destinations has a copy.
	if err = os.WriteFile(filepath.Join(root, "primary", "files", receipt.ID), bytes.Repeat([]byte("x"), len(payload)), 0600); err != nil {
		t.Fatal(err)
	}
	if got := transfer("GET", files+"/"+receipt.ID, nil, 200); !bytes.Equal(got, payload) {
		t.Fatal("wrong fallback content")
	}
	pending, _, err := repo.RepairStatus(ctx, "files", targets[0])
	if err != nil || pending != 1 {
		t.Fatalf("damaged primary pending count %d, err %v", pending, err)
	}
	// A newly opened service finds the repair in SQL without relying on the
	// uploading process. Once it acknowledges the job, both copies must match.
	reopened, err := db.OpenFileStore(ctx, secret[:], adapters)
	if err != nil {
		t.Fatal(err)
	}
	worker := storage.NewService(reopened, adapters, nil)
	workerCtx, stopWorker := context.WithTimeout(ctx, 10*time.Second)
	done := make(chan struct{})
	handlers := jobs.NewRegistry()
	handlers.RegisterRecovery("storage", storage.RepairKind, worker.RepairJob)
	go func() { defer close(done); jobs.NewRunner(queue, handlers, 1).Run(workerCtx) }()
	defer func() { stopWorker(); <-done }()
	ticks := time.NewTicker(20 * time.Millisecond)
	defer ticks.Stop()
	for pending != 0 {
		select {
		case <-workerCtx.Done():
			t.Fatal("worker did not restore original destination")
		case <-ticks.C:
			pending, _, err = reopened.RepairStatus(workerCtx, "files", targets[0])
			if err != nil {
				t.Fatal(err)
			}
		}
	}
	restored, err := os.ReadFile(filepath.Join(root, "primary", "files", receipt.ID))
	if err != nil || !bytes.Equal(restored, payload) {
		t.Fatalf("worker acknowledged an incorrect primary: %v", err)
	}
	checkStorageAccessRecovery(t, web, remote, transfer)
	web.call("DELETE", fmt.Sprintf("%s?version=%d", link, assigned.Version), nil, 204, nil)
	transfer("GET", files+"/"+receipt.ID, nil, 403)
	web.call("DELETE", keys+"/"+key.ID, nil, 204, nil)
	transfer("GET", files+"/"+receipt.ID, nil, 401)
}

func checkStorageReassignment(t *testing.T, web recordHTTPFixture, root, previous string, transfer func(string, string, []byte, int) []byte) {
	t.Helper()
	const bindings = "/api/web/admin/storage/assignments"
	const files = "/api/v1/storage/files"
	var extra storage.Connection
	web.call("POST", "/api/web/admin/storage/connections", map[string]string{"name": "replica", "type": "local", "root": "second"}, 201, &extra)
	web.call("PUT", bindings+"/files", map[string]string{"primaryId": "local", "replicaId": extra.ID}, 204, nil)
	web.call("PUT", bindings+"/files", map[string]string{"primaryId": extra.ID, "replicaId": extra.ID}, 400, nil)
	var after []storage.Assignment
	web.call("GET", bindings, nil, 200, &after)
	for _, want := range []storage.Assignment{
		{Purpose: "files", PrimaryID: "local", ReplicaID: extra.ID},
		{Purpose: "backups", PrimaryID: previous},
		{Purpose: "logs", PrimaryID: previous},
	} {
		if !slices.Contains(after, want) {
			t.Fatalf("missing assignment %v in %v", want, after)
		}
	}
	payload := []byte("after reassignment")
	var saved storage.File
	if err := json.Unmarshal(transfer("POST", files, payload, 201), &saved); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{"", "second"} {
		got, err := os.ReadFile(filepath.Join(root, dir, "files", saved.ID))
		if err != nil || !bytes.Equal(got, payload) {
			t.Fatalf("wrong new copy in %q: %v", dir, err)
		}
	}
	if got := transfer("GET", files+"/"+saved.ID, nil, 200); !bytes.Equal(got, payload) {
		t.Fatal("new file unavailable after reassignment")
	}
}

func checkStorageAccessRecovery(t *testing.T, web recordHTTPFixture, remote *storageAccount, transfer func(string, string, []byte, int) []byte) {
	t.Helper()
	const connections = "/api/web/admin/storage/connections"
	const binding = "/api/web/admin/storage/assignments/files"
	const files = "/api/v1/storage/files"
	payload := []byte("stored before credential rotation")
	options := map[string]string{"url": "https://dav.example.test/collection", "user": "team", "password": "initial"}
	var account storage.Connection
	web.call("POST", connections, map[string]any{"name": "Office", "type": "webdav", "root": "archive", "options": options}, 201, &account)
	path := connections + "/" + account.ID
	probe := func(expected bool) {
		t.Helper()
		var result map[string]any
		web.call("GET", path+"/status", nil, 200, &result)
		if len(result) != 2 || result["id"] != account.ID || result["reachable"] != expected {
			t.Fatal("unexpected probe response", result)
		}
	}
	probe(true)
	web.call("PUT", binding, map[string]any{"primaryId": account.ID, "replicaId": nil}, 204, nil)
	var saved storage.File
	if err := json.Unmarshal(transfer("POST", files, payload, 201), &saved); err != nil {
		t.Fatal(err)
	}
	remote.expired.Store(true)
	probe(false)
	options["password"] = "replacement"
	web.call("PUT", path+"/credentials", storage.Config{Type: "webdav", Root: "other", Options: options}, 409, nil)
	probe(false)
	web.call("PUT", path+"/credentials", storage.Config{Type: "webdav", Root: "archive", Options: options}, 204, nil)
	probe(true)
	var after []storage.Assignment
	web.call("GET", "/api/web/admin/storage/assignments", nil, 200, &after)
	if !slices.Contains(after, storage.Assignment{Purpose: "files", PrimaryID: account.ID}) {
		t.Fatal("assignment changed", after)
	}
	if got := transfer("GET", files+"/"+saved.ID, nil, 200); !bytes.Equal(got, payload) {
		t.Fatal("previous file unavailable after credential rotation")
	}
}
