package storageadapter

import (
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"

	"mpcrm/internal/core/storage"
)

func TestRemoveLocalFileOnlyAndPreserveGuardedVolume(t *testing.T) {
	ctx := t.Context()
	local := Local{LocalRoot: t.TempDir()}
	cfg := storage.Config{Type: local.Type(), Root: "data"}
	adapters := storage.NewAdapters(local)
	if err := adapters.Remove(ctx, cfg, objectKey); err != nil {
		t.Fatal(err)
	}
	source := fixtureFile(t, "data")
	if err := local.Put(ctx, cfg, objectKey, source, 4); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(local.LocalRoot, cfg.Root, objectKey)
	for _, bad := range []string{
		"files", "files/../" + objectKey, objectKey + "/", recordDir + "/",
		strings.Replace(objectKey, "files/", "backups/", 1),
		strings.Replace(objectKey, "files/", "logs/", 1),
		strings.Replace(recordKey, "/Вложения/", "/../", 1),
		strings.Replace(recordKey, "files/", "logs/", 1),
	} {
		if err := adapters.Remove(ctx, cfg, bad); !errors.Is(err, errKey) {
			t.Fatal(bad, err)
		}
	}
	if readData(t, target) != "data" {
		t.Fatal("invalid removal touched file")
	}
	for range 2 {
		if err := adapters.Remove(ctx, cfg, objectKey); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(source, target); err != nil {
		t.Fatal(err)
	}
	if err := adapters.Remove(ctx, cfg, objectKey); !errors.Is(err, storage.ErrUnavailable) {
		t.Fatal("link accepted", err)
	}
	if readData(t, source) != "data" {
		t.Fatal("removed link target")
	}
	local.LocalRoot = filepath.Join(local.LocalRoot, "missing")
	if err := local.Remove(ctx, cfg, objectKey); !errors.Is(err, storage.ErrUnavailable) {
		t.Fatal("missing base", err)
	}
}

func TestLocalRemovalWaitsForWritesToSameRecord(t *testing.T) {
	d := Local{LocalRoot: t.TempDir()}
	c := storage.Config{Type: d.Type()}
	src := fixtureFile(t, "file")
	if err := d.Put(t.Context(), c, recordKey, src, 4); err != nil {
		t.Fatal(err)
	}
	synctest.Test(t, func(t *testing.T) {
		resume := make(chan struct{})
		d.checkLocalRoot = func(_ *os.Root, create bool) error {
			if create {
				<-resume
			}
			return nil
		}
		writeDone := make(chan error, 1)
		other := strings.Replace(recordKey, "/Вложения/Файлы/", "/Комментарии/", 1)
		go func() { writeDone <- d.Put(t.Context(), c, other, src, 4) }()
		synctest.Wait()
		ctx, cancel := context.WithCancel(t.Context())
		removeDone := make(chan error, 1)
		go func() { removeDone <- d.Remove(ctx, c, recordKey) }()
		synctest.Wait()
		cancel()
		close(resume)
		if err := <-removeDone; !errors.Is(err, context.Canceled) {
			t.Fatal("removal raced a write to the same record", err)
		}
		if err := <-writeDone; err != nil {
			t.Fatal(err)
		}
	})
	if readData(t, filepath.Join(d.LocalRoot, recordKey)) != "file" {
		t.Fatal("canceled removal changed file")
	}
}

func TestLocalPrunesEmptyRecordFoldersOnly(t *testing.T) {
	ctx := t.Context()
	d := Local{LocalRoot: t.TempDir()}
	c := storage.Config{Type: d.Type(), Root: "office/team"}
	src := fixtureFile(t, "file")
	other := strings.Replace(recordKey, "/Вложения/Файлы/", "/Комментарии/", 1)
	for _, key := range []string{recordKey, stagedKey, other} {
		if err := d.Put(ctx, c, key, src, 4); err != nil {
			t.Fatal(err)
		}
	}
	for _, key := range []string{stagedKey, recordKey} {
		if err := d.Remove(ctx, c, key); err != nil {
			t.Fatal(err)
		}
	}
	base := filepath.Join(d.LocalRoot, c.Root)
	record := filepath.Dir(filepath.Dir(filepath.Join(base, recordDir)))
	if _, err := os.Stat(filepath.Join(record, "Вложения")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("empty attachment folders remain", err)
	}
	if readData(t, filepath.Join(base, other)) != "file" {
		t.Fatal("sibling folder changed")
	}
	for range 2 {
		if err := d.Remove(ctx, c, other); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Stat(record); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("empty record folder remains", err)
	}
	for _, dir := range []string{filepath.Dir(record), filepath.Join(base, "files/_staged")} {
		if info, err := os.Stat(dir); err != nil || !info.IsDir() {
			t.Fatalf("expected parent %q to remain: %v", dir, err)
		}
	}
}

func TestRemoveYandexSingleFileAndConfirmAsync(t *testing.T) {
	t.Run("legacy", func(t *testing.T) { checkYandexRemoval(t, objectKey) })
	t.Run("record", func(t *testing.T) { checkYandexRemoval(t, recordKey) })
}

func checkYandexRemoval(t *testing.T, key string) {
	const md5 = "ef838826f76032c766030b4154d5372f"
	cfg := storage.Config{Type: "yandex_disk", Root: "office", Options: map[string]string{"access_token": "sample", "user_id": "123"}}
	for _, tc := range []struct {
		name, kind      string
		status          int
		absent, success bool
	}{
		{"done", "file", 204, false, true}, {"async", "file", 202, true, true}, {"pending", "file", 202, false, false}, {"unavailable", "file", 503, false, false}, {"folder", "dir", 0, false, false}, {"absent", "", 0, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			deleted := false
			d := diskClient{transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.URL.Host != "cloud-api.yandex.net" || r.URL.Path != "/v1/disk/resources" || r.URL.Query().Get("path") != "disk:/office/"+key || r.Header.Get("Authorization") != "OAuth sample" {
					t.Fatal(r.Method, r.URL)
				}
				status, body := 200, `{"type":"`+tc.kind+`","md5":"`+md5+`"}`
				if r.Method == "DELETE" {
					if tc.kind != "file" || r.URL.Query().Get("md5") != md5 || r.URL.Query().Get("permanently") != "true" {
						t.Fatal("unexpected delete", r.URL)
					}
					deleted = true
					status = tc.status
				} else if r.Method != "GET" {
					t.Fatal(r.Method)
				} else if tc.kind == "" || deleted && tc.absent {
					status = 404
				}
				return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body)), Request: r}, nil
			})}
			if err := d.remove(t.Context(), cfg, key); (err == nil) != tc.success || deleted != (tc.kind == "file") {
				t.Fatal(deleted, err)
			}
		})
	}
}
