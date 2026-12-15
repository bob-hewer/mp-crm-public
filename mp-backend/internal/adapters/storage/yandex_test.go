package storageadapter

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"strings"
	"testing"

	"mpcrm/internal/core/storage"
)

func TestYandexUploadReadAndConfirm(t *testing.T) {
	for _, payload := range []string{"", "fixture bytes\x00"} {
		t.Run(fmt.Sprintf("%d-bytes", len(payload)), func(t *testing.T) { checkDiskRoundTrip(t, objectKey, payload) })
	}
	t.Run("record", func(t *testing.T) { checkDiskRoundTrip(t, recordKey, "record file") })
}

func checkDiskRoundTrip(t *testing.T, key, payload string) {
	t.Helper()
	sum := sha256.Sum256([]byte(payload))
	digest := hex.EncodeToString(sum[:])
	c := storage.Config{Type: "yandex_disk", Root: "office", Options: map[string]string{"access_token": "sample", "user_id": "123"}}
	dirs := map[string]bool{"disk:": true}
	checked, uploaded := false, false
	tr := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		status, body := 200, ""
		switch r.URL.Host {
		case "cloud-api.yandex.net":
			if r.Header.Get("Authorization") != "OAuth sample" {
				t.Fatal("missing API token")
			}
			p := r.URL.Query().Get("path")
			switch {
			case r.Method == "PUT" && r.URL.Path == "/v1/disk/resources":
				if !dirs[path.Dir(p)] || p == "disk:/office/"+key {
					t.Fatalf("unexpected directory %q", p)
				}
				dirs[p] = true
				status = 201
			case r.Method == "GET" && r.URL.Path == "/v1/disk/resources/upload" && p == "disk:/office/"+key:
				if !dirs["disk:/office/"+path.Dir(key)] || r.URL.Query().Get("overwrite") != "true" {
					t.Fatal("preparation did not create parents")
				}
				body = `{"href":"https://uploader.disk.yandex.net/blob?sig=test","method":"PUT","templated":false}`
			case r.Method == "GET" && r.URL.Path == "/v1/disk/resources/download" && p == "disk:/office/"+key:
				body = `{"href":"https://downloader.disk.yandex.net/blob?sig=test","method":"GET","templated":false}`
			case r.Method == "GET" && r.URL.Path == "/v1/disk/resources" && p == "disk:/office/"+key:
				if !uploaded {
					t.Fatal("confirmed before upload")
				}
				checked = true
				body = fmt.Sprintf(`{"type":"file","size":%d,"sha256":%q}`, len(payload), digest)
			default:
				t.Fatalf("unexpected API request: %s %s", r.Method, r.URL.Path)
			}
		case "uploader.disk.yandex.net":
			if r.Method != "PUT" || r.Header.Get("Authorization") != "" {
				t.Fatal("unsafe upload request")
			}
			bytes, err := io.ReadAll(r.Body)
			if err != nil || string(bytes) != payload || r.ContentLength != int64(len(payload)) {
				t.Fatal("incorrect upload body", err)
			}
			uploaded = true
			status = 202
		case "downloader.disk.yandex.net":
			if r.Method != "GET" || r.Header.Get("Authorization") != "" {
				t.Fatal("unsafe download request")
			}
			body = payload
		default:
			t.Fatal("unexpected host")
		}
		return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header), Request: r}, nil
	})
	f, err := os.Open(fixtureFile(t, payload))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	client := diskClient{transport: tr}
	if err := client.put(t.Context(), c, key, f, storage.DefaultUploadLimit); err != nil || !checked {
		t.Fatal("did not confirm async upload", err)
	}
	var dst strings.Builder
	if err := client.get(t.Context(), c, key, &dst, storage.DefaultUploadLimit); err != nil || dst.String() != payload {
		t.Fatal("download failed", err)
	}
}

func TestSignedDiskLinkRejectsForeignOriginAndUnsafeRedirect(t *testing.T) {
	c := storage.Config{Type: "yandex_disk", Options: map[string]string{"access_token": "fixture", "user_id": "42"}}
	for _, u := range []string{"http://downloader.disk.yandex.net/a", "https://unrelated.example/file", "https://user:pw@uploader.yandex.net/path", "https://uploader.yandex.net:8080/a", "https://downloader.disk.yandex.ru/redirect"} {
		tr := roundTripFunc(func(r *http.Request) (*http.Response, error) {
			status, body := 200, `{"method":"GET","href":"`+u+`"}`
			h := http.Header{}
			if r.URL.Host == "downloader.disk.yandex.ru" && r.URL.Path == "/redirect" {
				status = 302
				h.Set("Location", "https://unrelated.example/end")
			} else if r.URL.Host != "cloud-api.yandex.net" {
				t.Fatal("followed unsafe provider URL")
			}
			return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body)), Header: h, Request: r}, nil
		})
		if err := (diskClient{transport: tr}).get(context.Background(), c, objectKey, io.Discard, storage.DefaultUploadLimit); err == nil {
			t.Fatal("accepted unsafe handoff")
		}
	}
}

func TestYandexProbeCanReadParentOnlyWhenRootIsMissing(t *testing.T) {
	for _, tc := range []struct {
		code   int
		wantOK bool
	}{{404, true}, {403, false}, {500, false}} {
		calls := 0
		tr := roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if r.Method != "GET" || r.URL.Path != "/v1/disk/resources" {
				t.Fatal("probe wrote to disk")
			}
			calls++
			status, body := 200, `{"type":"dir"}`
			switch r.URL.Query().Get("path") {
			case "disk:/office/archive":
				status = tc.code
			case "disk:/office":
				if tc.code != 404 {
					t.Fatal("probe ignored authorization or provider failure")
				}
			default:
				t.Fatal("probed beyond first readable ancestor")
			}
			return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header), Request: r}, nil
		})
		c := storage.Config{Type: "yandex_disk", Root: "office/archive", Options: map[string]string{"access_token": "fixture", "user_id": "42"}}
		err := (diskClient{transport: tr}).probe(t.Context(), c)
		if (err == nil) != tc.wantOK || calls != (map[bool]int{true: 2, false: 1})[tc.wantOK] {
			t.Errorf("status %d: calls=%d err=%v", tc.code, calls, err)
		}
	}
}
