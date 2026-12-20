package storagepg_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	storageadapter "mpcrm/internal/adapters/storage"
	"mpcrm/internal/core/storage"
	testmetadata "mpcrm/internal/testutil/metadata"
)

// Identically named private roots on two Disks. Only account 101 receives a
// replacement grant. Signed links resolve to bytes held by this fixture.
type yandexTransport struct {
	revoked atomic.Bool
	files   sync.Map
}

func (d *yandexTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	reply := func(status int, body string) (*http.Response, error) {
		return &http.Response{StatusCode: status, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(strings.NewReader(body)), Request: r}, nil
	}
	switch r.URL.Host {
	case "oauth.yandex.ru":
		if r.URL.Path != "/token" || r.FormValue("client_id") != "installation" || r.FormValue("client_secret") != "client-secret" {
			return nil, errors.New("wrong installation")
		}
		return reply(200, fmt.Sprintf(`{"token_type":"bearer","access_token":"access-%s","expires_in":3600}`, r.FormValue("code")))
	case "transfer.disk.yandex.net":
		if r.Header.Get("Authorization") != "" {
			return nil, errors.New("Disk token attached to signed transfer")
		}
		if r.Method == "PUT" {
			data, err := io.ReadAll(r.Body)
			if err != nil {
				return nil, err
			}
			d.files.Store(r.URL.Path, string(data))
			return reply(201, "")
		}
		if data, ok := d.files.Load(r.URL.Path); ok {
			return reply(200, data.(string))
		}
		return reply(404, "")
	case "cloud-api.yandex.net":
		uid := "101"
		switch r.Header.Get("Authorization") {
		case "OAuth access-first":
			if d.revoked.Load() {
				return reply(401, `{"error":"UnauthorizedError","description":"access-first"}`)
			}
		case "OAuth access-second":
			uid = "202"
		case "OAuth access-replacement":
		default:
			return reply(403, "{}")
		}
		folder := r.URL.Query().Get("path")
		key := "/" + uid + strings.TrimPrefix(folder, "disk:")
		switch r.URL.Path {
		case "/v1/disk":
			return reply(200, `{"user":{"uid":`+uid+`}}`)
		case "/v1/disk/resources":
			if r.Method == "PUT" {
				return reply(201, "")
			}
			if folder == "disk:/CRM" {
				return reply(200, `{"type":"dir"}`)
			}
			if data, ok := d.files.Load(key); ok {
				raw := []byte(data.(string))
				return reply(200, fmt.Sprintf(`{"type":"file","size":%d,"sha256":"%x"}`, len(raw), sha256.Sum256(raw)))
			}
			return reply(404, "{}")
		case "/v1/disk/resources/upload", "/v1/disk/resources/download":
			method := "GET"
			if strings.HasSuffix(r.URL.Path, "/upload") {
				method = "PUT"
			}
			return reply(200, `{"method":"`+method+`","href":"https://transfer.disk.yandex.net`+key+`"}`)
		}
	}
	return nil, errors.New("unexpected provider request")
}

func TestYandexDiskAccountsAcrossRestartAndRevocation(t *testing.T) {
	ctx := t.Context()
	pool := testmetadata.Database(t)
	key := bytes.Repeat([]byte{7}, 32)
	openTestJobs(t, pool)
	transport := new(yandexTransport)
	original := http.DefaultTransport
	http.DefaultTransport = transport
	t.Cleanup(func() { http.DefaultTransport = original })
	var logs bytes.Buffer
	var assignment storage.Assignment
	var uploaded storage.File
	const payload = "first upload"
	for launch := range 2 {
		provider := storageadapter.YandexDisk{OAuth: func(string) (string, string, bool) { return "installation", "client-secret", true }}
		adapters := storage.NewAdapters(&storageadapter.Local{}, provider)
		db := fixtureService(t, pool)
		open := db.OpenFileStore
		if launch > 0 {
			open = db.LoadFileStore
		}
		store, err := open(ctx, key, adapters)
		if err != nil {
			t.Fatal(err)
		}
		files := storage.NewService(store, adapters, log.New(&logs, "", 0))
		flows := storage.NewOAuthFlows("https://crm.example", adapters, store.GetConnection)
		connect := connectProvider(t, flows, store, provider.Type())
		if launch == 0 {
			assignment.Purpose = storage.Files
			for _, grant := range []string{"first", "second"} {
				if err := connect(grant, "CRM", ""); err != nil {
					t.Fatal(err)
				}
				list, err := store.ListConnections(ctx)
				if err != nil {
					t.Fatal(err)
				}
				for _, c := range list {
					if c.OAuth && c.ID != assignment.PrimaryID {
						if grant == "first" {
							assignment.PrimaryID = c.ID
						} else {
							assignment.ReplicaID = c.ID
						}
					}
				}
			}
			if err := store.SetAssignment(ctx, assignment); err != nil {
				t.Fatal(err)
			}
			uploaded, err = files.Upload(ctx, storage.Files, strings.NewReader(payload))
			if err != nil || !uploaded.PrimaryReady || !uploaded.ReplicaReady {
				t.Fatal("both writes must succeed", err)
			}
			for _, uid := range []string{"101", "202"} {
				if data, ok := transport.files.Load("/" + uid + "/CRM/files/" + uploaded.ID); !ok || data != payload {
					t.Fatal("file not placed on both disks")
				}
			}
			continue
		}
		check := func(first bool) {
			t.Helper()
			for id, want := range map[string]bool{assignment.PrimaryID: first, assignment.ReplicaID: true} {
				if ok, err := files.ProbeConnection(ctx, id); err != nil || ok != want {
					t.Fatal("wrong connection state", err)
				}
			}
		}
		check(true)
		transport.revoked.Store(true)
		check(false)
		if err := connect("second", "", assignment.PrimaryID); !errors.Is(err, storage.ErrConflict) {
			t.Fatal("replaced the primary disk", err)
		}
		check(false)
		f, err := files.Upload(ctx, storage.Files, strings.NewReader("after revocation"))
		if err != nil || f.PrimaryReady || !f.ReplicaReady || logs.Len() == 0 {
			t.Fatal("lost working replica or missing incident log", err)
		}
		if err := connect("replacement", "", assignment.PrimaryID); err != nil {
			t.Fatal(err)
		}
		check(true)
		if a, err := store.GetAssignment(ctx, storage.Files); err != nil || a != assignment {
			t.Fatal("changed assignment", err)
		}
		transport.files.Delete("/202/CRM/files/" + uploaded.ID)
		_, reader, err := files.Download(ctx, storage.Files, uploaded.ID)
		if err != nil {
			t.Fatal(err)
		}
		content, err := io.ReadAll(reader)
		reader.Close()
		if err != nil || string(content) != payload {
			t.Fatal("lost original file", err)
		}
		list, err := store.ListConnections(ctx)
		raw, _ := json.Marshal(list)
		if err != nil || len(list) != 3 {
			t.Fatal("catalog changed after reconnect", err)
		}
		for _, private := range []string{"access-", "client-secret", "access_token"} {
			if bytes.Contains(raw, []byte(private)) || strings.Contains(logs.String(), private) {
				t.Fatal("leaked storage credentials")
			}
		}
	}
}
