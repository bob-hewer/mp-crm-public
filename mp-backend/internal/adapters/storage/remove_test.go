package storageadapter

import (
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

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
	for _, bad := range []string{"files", "files/../" + objectKey, strings.Replace(objectKey, "files/", "backups/", 1), strings.Replace(objectKey, "files/", "logs/", 1), objectKey + "/"} {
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

func TestRemoveYandexSingleFileAndConfirmAsync(t *testing.T) {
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
				if r.URL.Host != "cloud-api.yandex.net" || r.URL.Path != "/v1/disk/resources" || r.URL.Query().Get("path") != "disk:/office/"+objectKey || r.Header.Get("Authorization") != "OAuth sample" {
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
			if err := d.remove(t.Context(), cfg, objectKey); (err == nil) != tc.success || deleted != (tc.kind == "file") {
				t.Fatal(deleted, err)
			}
		})
	}
}
