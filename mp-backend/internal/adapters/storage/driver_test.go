package storageadapter

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"golang.org/x/net/webdav"

	"mpcrm/internal/core/storage"
)

const (
	objectKey = "files/12345678-9abc-4def-89ab-cdef12345678"
	stagedKey = "files/_staged/12345678-9abc-4def-89ab-cdef12345678"
	recordDir = "files/Заказы/Заказ № 1 - 43554321-9abc-4def-89ab-cdef12345678/Вложения/Файлы"
	recordKey = recordDir + "/Счёт - 12345678-9abc-4def-89ab-cdef12345678.pdf"
)

func fixtureFile(t *testing.T, data string) string {
	t.Helper()
	filename := filepath.Join(t.TempDir(), "data")
	if err := os.WriteFile(filename, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	return filename
}

func readData(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestLocalNamedRecordFolders(t *testing.T) {
	d := Local{LocalRoot: t.TempDir()}
	checkRecordTransfers(t, d, storage.Config{Type: d.Type(), Root: "office/team"}, d.LocalRoot)
}

// The same file ID may exist at a staged and a final destination during promotion.
// Removing either key must leave all other copies and siblings alone.
func checkRecordTransfers(t *testing.T, provider storage.Adapter, c storage.Config, base string) {
	t.Helper()
	d := storage.NewAdapters(provider)
	ctx := t.Context()
	sibling := recordDir + "/Счёт - 22222222-9abc-4def-89ab-cdef12345678.pdf"
	keys := []string{objectKey, stagedKey, recordKey, sibling}
	for _, key := range keys {
		src := fixtureFile(t, key)
		if err := d.Put(ctx, c, key, src, storage.DefaultUploadLimit); err != nil {
			t.Fatalf("put %q: %v", key, err)
		}
		if got := readData(t, filepath.Join(base, c.Root, key)); got != key {
			t.Fatalf("stored %q for %q", got, key)
		}
	}
	for _, key := range []string{stagedKey, recordKey} {
		dst := fixtureFile(t, "previous")
		if _, err := d.Get(ctx, c, key, dst, storage.DefaultUploadLimit); err != nil || readData(t, dst) != key {
			t.Fatalf("get %q: %v", key, err)
		}
		for range 2 {
			if err := d.Remove(ctx, c, key); err != nil {
				t.Fatalf("remove %q: %v", key, err)
			}
		}
		if _, err := os.Stat(filepath.Join(base, c.Root, key)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected %q to be absent: %v", key, err)
		}
	}
	entries, err := os.ReadDir(filepath.Join(base, c.Root, recordDir))
	if err != nil || len(entries) != 1 || entries[0].Name() != filepath.Base(sibling) {
		t.Fatalf("unexpected files left in record folder: %v, %v", entries, err)
	}
	for _, key := range []string{objectKey, sibling} {
		if got := readData(t, filepath.Join(base, c.Root, key)); got != key {
			t.Fatalf("changed neighboring file %q", key)
		}
	}
}

func TestLocalRecordDirectoryRejectsIntermediateLink(t *testing.T) {
	d := Local{LocalRoot: t.TempDir()}
	c := storage.Config{Type: d.Type()}
	ctx := t.Context()
	src := fixtureFile(t, "original")
	if err := d.Put(ctx, c, recordKey, src, storage.DefaultUploadLimit); err != nil {
		t.Fatal(err)
	}
	parent := filepath.Dir(filepath.Join(d.LocalRoot, recordDir))
	if err := os.Rename(parent, parent+"-other"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Base(parent)+"-other", parent); err != nil {
		t.Fatal(err)
	}
	if _, err := d.Get(ctx, c, recordKey, fixtureFile(t, ""), storage.DefaultUploadLimit); !errors.Is(err, storage.ErrUnavailable) {
		t.Fatal("read through intermediate link", err)
	}
	if err := d.Put(ctx, c, recordKey, fixtureFile(t, "changed"), storage.DefaultUploadLimit); !errors.Is(err, storage.ErrUnavailable) {
		t.Fatal("write through intermediate link", err)
	}
	if err := d.Remove(ctx, c, recordKey); !errors.Is(err, storage.ErrUnavailable) {
		t.Fatal("removal through intermediate link", err)
	}
	if readData(t, filepath.Join(d.LocalRoot, recordKey)) != "original" {
		t.Fatal("changed linked file")
	}
}

func TestLocalPurposesAndProbe(t *testing.T) {
	d := Local{LocalRoot: t.TempDir()}
	c := storage.Config{Type: "local", Root: "tenant/export"}
	if err := d.Probe(t.Context(), c); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(d.LocalRoot, "tenant")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("probe created a directory: %v", err)
	}
	src := fixtureFile(t, "fixture bytes\x00")
	dst := fixtureFile(t, "old")
	for _, purpose := range []string{"files", "backups", "logs"} {
		key := purpose + strings.TrimPrefix(objectKey, "files")
		if err := d.Put(t.Context(), c, key, src, storage.DefaultUploadLimit); err != nil {
			t.Fatal(err)
		}
		if got := readData(t, filepath.Join(d.LocalRoot, c.Root, key)); got != "fixture bytes\x00" {
			t.Fatal("wrong stored bytes")
		}
		if digest, err := d.Get(t.Context(), c, key, dst, storage.DefaultUploadLimit); err != nil || digest != fmt.Sprintf("%x", sha256.Sum256([]byte("fixture bytes\x00"))) {
			t.Fatalf("download digest %q, err %v", digest, err)
		}
		if got := readData(t, dst); got != "fixture bytes\x00" {
			t.Fatal("wrong fetched bytes")
		}
	}
	if _, err := d.Get(t.Context(), storage.Config{Type: "local"}, objectKey, dst, storage.DefaultUploadLimit); err == nil {
		t.Fatal("read another root")
	}
	if got := readData(t, dst); got != "fixture bytes\x00" {
		t.Fatal("failed get changed destination")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := d.Put(ctx, c, objectKey, fixtureFile(t, "changed"), storage.DefaultUploadLimit); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled put: %v", err)
	}
	if got := readData(t, filepath.Join(d.LocalRoot, c.Root, objectKey)); got != "fixture bytes\x00" {
		t.Fatal("cancelled write replaced stored file")
	}
}

// Embed the unused repository methods so the test exercises the actual transfer
// and failover service without requiring a storage database.
type localDownloadStore struct {
	storage.Repository
	file    storage.File
	missing []string
}

func (s *localDownloadStore) GetFile(context.Context, string) (storage.File, error) {
	return s.file, nil
}

func (s *localDownloadStore) GetConnection(_ context.Context, id string) (storage.Connection, error) {
	return storage.Connection{ID: id, Config: storage.Config{Type: "local", Root: id}}, nil
}

func (s *localDownloadStore) MarkMissing(_ context.Context, _ string, target string, _ string) (bool, error) {
	s.missing = append(s.missing, target)
	return true, nil
}

type failingStagingLocal struct{ Local }

func (d failingStagingLocal) Get(ctx context.Context, c storage.Config, key, path string, limit int64) (string, error) {
	// Replacing the staged placeholder with a directory makes the final rename
	// fail after the real Local adapter has read all source bytes.
	if err := os.Remove(path); err != nil {
		return "", err
	}
	if err := os.Mkdir(path, 0700); err != nil {
		return "", err
	}
	defer os.Remove(path)
	return d.Local.Get(ctx, c, key, path, limit)
}

func TestDownloadStagingFailureLeavesLocalCopiesReady(t *testing.T) {
	const payload = "intact copy"
	d := Local{LocalRoot: t.TempDir()}
	repo := &localDownloadStore{file: storage.File{
		ID: strings.TrimPrefix(objectKey, "files/"), Purpose: "files", Size: int64(len(payload)),
		SHA256:    fmt.Sprintf("%x", sha256.Sum256([]byte(payload))),
		PrimaryID: "primary", ReplicaID: "replica", PrimaryReady: true, ReplicaReady: true,
	}}
	src := fixtureFile(t, payload)
	for _, id := range []string{repo.file.PrimaryID, repo.file.ReplicaID} {
		c, err := repo.GetConnection(t.Context(), id)
		if err != nil {
			t.Fatal(err)
		}
		if err := d.Put(t.Context(), c.Config, objectKey, src, storage.DefaultUploadLimit); err != nil {
			t.Fatal(err)
		}
	}

	svc := storage.NewService(repo, failingStagingLocal{d}, nil)
	if _, body, err := svc.Download(t.Context(), "files", repo.file.ID); body != nil || !errors.Is(err, storage.ErrUnavailable) {
		t.Fatalf("download through failed staging: %v, %v", body, err)
	}
	if len(repo.missing) != 0 {
		t.Fatalf("staging failure queued repair for healthy copies: %v", repo.missing)
	}
	for _, id := range []string{repo.file.PrimaryID, repo.file.ReplicaID} {
		if got := readData(t, filepath.Join(d.LocalRoot, id, objectKey)); got != payload {
			t.Fatalf("copy %s changed: %q", id, got)
		}
	}
}

func TestLocalConfinementAndLimits(t *testing.T) {
	d := Local{LocalRoot: t.TempDir()}
	src := fixtureFile(t, "example")
	dst := fixtureFile(t, "kept")
	c := storage.Config{Type: "local", Root: "one"}
	if err := d.Put(t.Context(), c, objectKey, src, storage.DefaultUploadLimit); err != nil {
		t.Fatal(err)
	}
	for _, root := range []string{"../one", "/one", "./one", "one//two", "one/", "x:y", "x\\y"} {
		if err := d.Put(t.Context(), storage.Config{Type: "local", Root: root}, objectKey, src, storage.DefaultUploadLimit); err == nil {
			t.Errorf("accepted root %q", root)
		}
	}
	for _, key := range []string{"../" + objectKey, "files/../" + objectKey, "files/NAME", "other/12345678-9abc-4def-89ab-cdef12345678", strings.ToUpper(objectKey), "files/00000000-0000-0000-0000-000000000000"} {
		if _, err := d.Get(t.Context(), c, key, dst, storage.DefaultUploadLimit); err == nil {
			t.Errorf("accepted key %q", key)
		}
	}
	if err := os.Symlink("one", filepath.Join(d.LocalRoot, "two")); err != nil {
		t.Fatal(err)
	}
	if _, err := d.Get(t.Context(), storage.Config{Type: "local", Root: "two"}, objectKey, dst, storage.DefaultUploadLimit); err == nil {
		t.Error("read via aliased connection")
	}
	if err := os.Symlink("../files", filepath.Join(d.LocalRoot, "one/backups")); err != nil {
		t.Fatal(err)
	}
	if err := d.Put(t.Context(), c, strings.Replace(objectKey, "files/", "backups/", 1), src, storage.DefaultUploadLimit); err == nil {
		t.Error("accepted symlink in purpose directory")
	}
	obj := filepath.Join(d.LocalRoot, c.Root, objectKey)
	if err := os.Remove(obj); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(src, obj); err != nil {
		t.Fatal(err)
	}
	if _, err := d.Get(t.Context(), c, objectKey, dst, storage.DefaultUploadLimit); err == nil {
		t.Fatal("read symlink object")
	}
	if err := os.Remove(obj); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(obj, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(obj, storage.DefaultUploadLimit+1); err != nil {
		t.Fatal(err)
	}
	if _, err := d.Get(t.Context(), c, objectKey, dst, storage.DefaultUploadLimit); err == nil {
		t.Fatal("read oversized object")
	}
	if got := readData(t, dst); got != "kept" {
		t.Fatal("failed read changed destination")
	}
	if err := d.Put(t.Context(), c, objectKey, obj, storage.DefaultUploadLimit); err == nil {
		t.Fatal("accepted oversized input")
	}
}

func googleOptions(t *testing.T) map[string]string {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(map[string]string{"type": "service_account", "client_email": "example@test.iam.gserviceaccount.com", "private_key": string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})), "token_uri": "https://oauth2.googleapis.com/token"})
	if err != nil {
		t.Fatal(err)
	}
	return map[string]string{"root_folder_id": "folder_test-1234", "service_account_credentials": string(raw)}
}

func TestValidateCloudConnections(t *testing.T) {
	tests := []struct {
		p storage.ConfigRules
		c storage.Config
	}{
		{S3{}, storage.Config{Type: "s3", Options: map[string]string{"bucket": "fixture-bucket", "access_key_id": "key", "secret_access_key": "private"}}},
		{WebDAV{}, storage.Config{Type: "webdav", Options: map[string]string{"url": "https://webdav.example/department", "user": "fixture", "password": "private"}}},
		{&GoogleDrive{}, storage.Config{Type: "google_drive", Options: googleOptions(t)}},
		{YandexDisk{}, storage.Config{Type: "yandex_disk", Options: map[string]string{"access_token": "y0_example", "user_id": "12345"}}},
	}
	for _, tc := range tests {
		c := tc.c
		if err := tc.p.Validate(c); err != nil {
			t.Fatalf("%s: %v", c.Type, err)
		}
		for _, key := range slices.Collect(maps.Keys(c.Options)) {
			v := c.Options[key]
			delete(c.Options, key)
			if err := tc.p.Validate(c); err == nil {
				t.Errorf("%s accepted missing %s", c.Type, key)
			}
			c.Options[key] = v
		}
		c.Options["command"] = "secret"
		if err := tc.p.Validate(c); err == nil || strings.Contains(err.Error(), "secret") {
			t.Errorf("%s accepted/leaked unexpected option", c.Type)
		}
	}
	for _, uri := range []string{"http://webdav.example", "https://user:pass@webdav.example", "https://webdav.example/path?token=private", "https://webdav.example/#private", "https://webdav.example/%2e%2e/path"} {
		if err := (WebDAV{}).Validate(storage.Config{Type: "webdav", Options: map[string]string{"url": uri, "user": "u", "password": "pw"}}); err == nil {
			t.Errorf("accepted URL %q", uri)
		}
	}
	opts := googleOptions(t)
	opts["service_account_credentials"] = strings.Replace(opts["service_account_credentials"], "oauth2.googleapis.com", "private.example", 1)
	if err := (&GoogleDrive{}).Validate(storage.Config{Type: "google_drive", Options: opts}); err == nil {
		t.Fatal("accepted arbitrary token issuer")
	}
}

func TestDestinationIgnoresCredentialsAndNormalizesEndpoints(t *testing.T) {
	a := storage.Config{Type: "webdav", Root: "files", Options: map[string]string{"url": "https://EXAMPLE.org:443/store/", "user": "alice", "password": "p"}}
	b := storage.Config{Type: "webdav", Options: map[string]string{"url": "https://example.org/store/files", "user": "bob", "password": "q"}}
	if (WebDAV{}).Destination(a) != (WebDAV{}).Destination(b) {
		t.Fatal("equivalent WebDAV roots identified as independent")
	}
	b.Root = "different"
	if (WebDAV{}).Destination(a) == (WebDAV{}).Destination(b) {
		t.Fatal("distinct roots identified as equal")
	}
}

func TestWebDAVTransfersThroughRclone(t *testing.T) {
	if _, err := exec.LookPath("rclone"); err != nil {
		t.Skip("requires rclone executable")
	}
	dir := t.TempDir()
	dav := &webdav.Handler{FileSystem: webdav.Dir(dir), LockSystem: webdav.NewMemLS()}
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, p, ok := r.BasicAuth()
		if !ok || u != "fixture" || p != "non-secret test\u0020password" {
			w.Header().Set("WWW-Authenticate", `Basic realm="fixture"`)
			http.Error(w, "credentials required", 401)
			return
		}
		dav.ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)
	cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})
	t.Setenv("SSL_CERT_FILE", fixtureFile(t, string(cert)))
	t.Setenv("RCLONE_CONFIG_STORAGE_TYPE", "local")
	t.Setenv("RCLONE_DRY_RUN", "true")
	c := storage.Config{Type: "webdav", Options: map[string]string{"url": server.URL, "user": "fixture", "password": "non-secret test password"}}
	d := WebDAV{transport: server.Client().Transport}
	if err := d.Probe(t.Context(), c); err != nil {
		t.Fatalf("probe: %v", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 0 {
		t.Fatal("probe modified remote", err)
	}
	c.Root = "office"
	src := fixtureFile(t, "hello cloud\x00")
	dst := fixtureFile(t, "kept")
	if err := d.Put(t.Context(), c, objectKey, src, storage.DefaultUploadLimit); err != nil {
		t.Fatal(err)
	}
	if got := readData(t, filepath.Join(dir, c.Root, objectKey)); got != "hello cloud\x00" {
		t.Fatal("missing remote bytes")
	}
	if _, err := d.Get(t.Context(), c, objectKey, dst, storage.DefaultUploadLimit); err != nil {
		t.Fatal(err)
	}
	if got := readData(t, dst); got != "hello cloud\x00" {
		t.Fatal("wrong download")
	}
	if _, err := d.Get(t.Context(), c, strings.Replace(objectKey, "files", "logs", 1), dst, storage.DefaultUploadLimit); err == nil {
		t.Fatal("missing object accepted")
	}
	if got := readData(t, dst); got != "hello cloud\x00" {
		t.Fatal("failed download replaced destination")
	}
	for range 2 {
		if err := d.Remove(t.Context(), c, objectKey); err != nil {
			t.Fatal("remove WebDAV file", err)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, c.Root, objectKey)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("WebDAV file remains", err)
	}
	checkRecordTransfers(t, d, c, dir)
	checkDiskFolders(t, d, c, dir)
	checkWebDAVMarkers(t, d, c, dir)
	if err := os.WriteFile(filepath.Join(dir, "occupied"), []byte("file, not collection"), 0600); err != nil {
		t.Fatal(err)
	}
	c.Root = "occupied"
	if err := d.Probe(t.Context(), c); !errors.Is(err, storage.ErrUnavailable) {
		t.Fatal("WebDAV file accepted as connection root", err)
	}
	c.Root = ""
	c.Options["url"] = server.URL + "/occupied"
	if err := d.Probe(t.Context(), c); !errors.Is(err, storage.ErrUnavailable) {
		t.Fatal("WebDAV file accepted as base URL", err)
	}
	c.Options["url"] = server.URL
	c.Root = "office"
	c.Options["password"] = "invalid-secret-token"
	if err := d.Probe(t.Context(), c); err == nil || strings.Contains(err.Error(), "invalid-secret-token") || strings.Contains(err.Error(), server.URL) {
		t.Fatal("unavailable status leaked provider detail")
	}
}

func TestLocalMissingBaseRemainsUnavailableUntilPut(t *testing.T) {
	d := Local{LocalRoot: filepath.Join(t.TempDir(), "storage")}
	c := storage.Config{Type: "local"}
	if err := d.Probe(t.Context(), c); !errors.Is(err, storage.ErrUnavailable) {
		t.Fatalf("missing base: %v", err)
	}
	if err := d.Put(t.Context(), c, objectKey, fixtureFile(t, "fixture"), storage.DefaultUploadLimit); err != nil {
		t.Fatal(err)
	}
	if err := d.Probe(t.Context(), c); err != nil {
		t.Fatalf("initialized base: %v", err)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (fn roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) { return fn(req) }

func TestYandexPreparationVerifiesAccountBeforeRotation(t *testing.T) {
	const token = "test-token"
	for _, tc := range []struct {
		name, declared, body, want string
		status                     int
		unavailable                bool
	}{
		{"new", "", `{"user":{"uid":"123"}}`, "123", 200, false},
		{"rotate", "123", `{"user":{"uid":123}}`, "123", 200, false},
		{"wrong account", "456", `{"user":{"uid":"123"}}`, "", 200, false},
		{"provider fault", "", `secret provider detail`, "", 503, true},
		{"revoked", "", `secret provider detail`, "", 401, false},
		{"malformed identity", "", `{"user":{"uid":"other"}}`, "", 200, true},
		{"redirect", "", `secret provider detail`, "", 307, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := storage.Config{Type: "yandex_disk", Root: "work", Options: map[string]string{"access_token": token}}
			if tc.declared != "" {
				c.Options["user_id"] = tc.declared
			}
			tr := roundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.URL.String() != "https://cloud-api.yandex.net/v1/disk?fields=user.uid" || r.Method != "GET" || r.Header.Get("Authorization") != "OAuth "+token {
					t.Fatal("unexpected identity request")
				}
				h := make(http.Header)
				if tc.status == 307 {
					h.Set("Location", "https://other.invalid")
				}
				return &http.Response{StatusCode: tc.status, Header: h, Body: io.NopCloser(strings.NewReader(tc.body)), Request: r}, nil
			})
			got, err := prepare(t.Context(), c, tr)
			if tc.want != "" {
				if err != nil || got.Options["user_id"] != tc.want || (YandexDisk{}).Validate(got) != nil || c.Options["user_id"] != tc.declared {
					t.Fatalf("unverified account: %v", err)
				}
			} else if err == nil || errors.Is(err, storage.ErrUnavailable) != tc.unavailable || strings.Contains(err.Error(), "secret") {
				t.Fatalf("wrong failure: %v", err)
			}
		})
	}
}

func TestConnectionRootsSupportCanonicalInternationalPaths(t *testing.T) {
	a := storage.Config{Type: "webdav", Root: "Резервные копии", Options: map[string]string{"url": "https://EXAMPLE.org/Хранилище", "user": "u", "password": "p"}}
	b := storage.Config{Type: "webdav", Options: map[string]string{"url": "https://example.org/" + url.PathEscape("Хранилище") + "/" + url.PathEscape("Резервные копии"), "user": "u", "password": "p"}}
	if (WebDAV{}).Validate(a) != nil || (WebDAV{}).Validate(b) != nil || (WebDAV{}).Destination(a) != (WebDAV{}).Destination(b) {
		t.Fatal("equivalent international path rejected")
	}
	for _, bad := range []string{"https://example.org/dir%2fother", "https://example.org/%2E%2E/sub", "https://example.org/%00", "https://example.org/a%5cb"} {
		a.Options["url"] = bad
		if (WebDAV{}).Validate(a) == nil {
			t.Errorf("accepted ambiguous URL %s", bad)
		}
	}
}

func TestDriveRequiresStableFolderID(t *testing.T) {
	opts := googleOptions(t)
	for _, alias := range []string{"root", "appDataFolder"} {
		opts["root_folder_id"] = alias
		if err := (&GoogleDrive{}).Validate(storage.Config{Type: "google_drive", Options: opts}); err == nil {
			t.Errorf("accepted account-dependent alias %q", alias)
		}
	}
}

func TestLocalRootGuardPrecedesAccessToConnection(t *testing.T) {
	base := t.TempDir()
	var creates []bool
	d := Local{LocalRoot: base, checkLocalRoot: func(r *os.Root, creating bool) error {
		creates = append(creates, creating)
		if r.Name() != base {
			t.Fatal("guard received a connection subdirectory")
		}
		return errors.New("volume mismatch")
	}}
	c := storage.Config{Type: "local", Root: "archive"}
	tmp := fixtureFile(t, "data")
	putErr := d.Put(t.Context(), c, objectKey, tmp, storage.DefaultUploadLimit)
	_, getErr := d.Get(t.Context(), c, objectKey, tmp, storage.DefaultUploadLimit)
	if putErr == nil || getErr == nil || d.Probe(t.Context(), c) == nil {
		t.Fatal("unverified local volume accepted")
	}
	if !slices.Equal(creates, []bool{true, false, false}) {
		t.Fatal("wrong root guard invocation", creates)
	}
	listing, err := os.ReadDir(base)
	if err != nil || len(listing) > 0 {
		t.Fatal("opened connection before guard")
	}
}
