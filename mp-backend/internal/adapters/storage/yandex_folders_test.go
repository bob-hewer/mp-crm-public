package storageadapter

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"

	"mpcrm/internal/core/storage"
)

func diskFolderFixture(t *testing.T, uidStatus int, handler func(*http.Request) (int, string)) diskClient {
	t.Helper()
	return diskClient{transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		t.Helper()
		if r.URL.Scheme != "https" || r.URL.Host != "cloud-api.yandex.net" || r.Header.Get("Authorization") != "OAuth test-token" {
			t.Fatal("request did not use authenticated Disk origin")
		}
		var status int
		var body string
		switch r.URL.Path {
		case "/v1/disk":
			if r.Method != "GET" || r.URL.Query().Get("fields") != "user.uid" {
				t.Fatal("invalid Disk identity lookup")
			}
			status, body = uidStatus, `{"user":{"uid":"42"}}`
		case "/v1/disk/resources":
			status, body = handler(r)
		default:
			t.Fatal("unexpected Disk resource", r.URL.Path)
		}
		h := make(http.Header)
		if status == 302 {
			h.Set("Location", "https://elsewhere.invalid")
		}
		return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body)), Header: h, Request: r}, nil
	})}
}

func TestYandexFolderPagesIncludeOnlyUsableFolders(t *testing.T) {
	c := storage.Config{Type: "yandex_disk", Options: map[string]string{"access_token": "test-token"}}
	d := diskFolderFixture(t, 200, func(r *http.Request) (int, string) {
		q := r.URL.Query()
		if r.Method != "GET" || q.Get("path") != "disk:/" || q.Get("sort") != "name" || q.Get("limit") == "" {
			t.Fatal("invalid folder listing", q)
		}
		switch q.Get("offset") {
		case "0":
			return 200, `{"type":"dir","_embedded":{"offset":0,"total":4,"items":[{"type":"file","name":"pic.jpg"},{"type":"dir","name":"bad/name"}]}}`
		case "2":
			return 200, `{"type":"dir","_embedded":{"offset":2,"total":4,"items":[{"type":"dir","name":"📁 Архив"},{"type":"file","name":"b"}]}}`
		}
		t.Fatal("unexpected Disk offset", q)
		return 0, ""
	})
	page, err := d.listFolders(t.Context(), c, "", "")
	if err != nil || len(page.Folders) != 0 || page.NextCursor != "2" {
		t.Fatal(page, err)
	}
	page, err = d.listFolders(t.Context(), c, "", page.NextCursor)
	if err != nil || len(page.Folders) != 1 || page.Folders[0].ID != "📁 Архив" || page.NextCursor != "" {
		t.Fatal(page, err)
	}
}

func TestYandexCreatesOneSelectableFolderAndMapsErrors(t *testing.T) {
	c := storage.Config{Type: "yandex_disk", Options: map[string]string{"access_token": "test-token", "user_id": "42"}}
	for _, tc := range []struct {
		status int
		body   string
		want   error
	}{
		{201, "", nil}, {400, "", storage.ErrInvalid}, {401, "", storage.ErrProviderDenied}, {403, "", storage.ErrProviderDenied}, {404, "", storage.ErrNotFound},
		{409, `{"error":"DiskResourceAlreadyExistsError"}`, storage.ErrConflict}, {409, `{"error":"DiskPathDoesntExistsError"}`, storage.ErrNotFound}, {429, "", storage.ErrUnavailable}, {502, "", storage.ErrUnavailable}, {302, "", storage.ErrUnavailable},
	} {
		t.Run(fmt.Sprint(tc.status, tc.want), func(t *testing.T) {
			d := diskFolderFixture(t, 200, func(r *http.Request) (int, string) {
				if r.Method != "PUT" || r.URL.Query().Get("path") != "disk:/📁 Архив/Отчёты (2026)" {
					t.Fatal("bad create request", r.URL)
				}
				return tc.status, tc.body
			})
			f, err := d.createFolder(t.Context(), c, "📁 Архив", "Отчёты (2026)")
			if !errors.Is(err, tc.want) {
				t.Fatal(f, err)
			}
			if err == nil {
				cc := c
				cc.Root = f.ID
				if f.ID != "📁 Архив/Отчёты (2026)" || f.Name != "Отчёты (2026)" || (YandexDisk{}).Validate(cc) != nil {
					t.Fatal("unusable connection root", f)
				}
			}
		})
	}
}

func TestYandexFolderBrowserRejectsInvalidInputBeforeMutation(t *testing.T) {
	c := storage.Config{Type: "yandex_disk", Options: map[string]string{"access_token": "test-token", "user_id": "42"}}
	d := diskClient{transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		t.Fatal("invalid argument reached provider")
		return nil, nil
	})}
	for _, cursor := range []string{"-1", "1.5", "002", "https://elsewhere.invalid", "9223372036854775808"} {
		if _, err := d.listFolders(t.Context(), c, "", cursor); !errors.Is(err, storage.ErrInvalid) {
			t.Fatal(cursor, err)
		}
	}
	for _, p := range []string{"disk:/outside", "/leading", "some/../sibling"} {
		if _, err := d.listFolders(t.Context(), c, p, ""); !errors.Is(err, storage.ErrInvalid) {
			t.Fatal(p, err)
		}
	}
	for _, n := range []string{"", "..", "nested/name", strings.Repeat("x", 256)} {
		if _, err := d.createFolder(t.Context(), c, "", n); !errors.Is(err, storage.ErrInvalid) {
			t.Fatal(n, err)
		}
	}
	d = diskFolderFixture(t, 401, func(*http.Request) (int, string) { t.Fatal("denied identity reached Disk resources"); return 0, "" })
	if _, err := d.createFolder(t.Context(), c, "", "A"); !errors.Is(err, storage.ErrProviderDenied) {
		t.Fatal(err)
	}
	c.Options["user_id"] = "43"
	d = diskFolderFixture(t, 200, func(*http.Request) (int, string) { t.Fatal("mismatched identity reached Disk resources"); return 0, "" })
	if _, err := d.createFolder(t.Context(), c, "", "A"); !errors.Is(err, storage.ErrInvalid) {
		t.Fatal(err)
	}
}

func TestYandexFolderSelectionPreservesExistingLongComponents(t *testing.T) {
	old := strings.Repeat("𠀀", 100)
	cfg := storage.Config{Type: "yandex_disk", Root: old, Options: map[string]string{"access_token": "test-token", "user_id": "42"}}
	if !validRoot(old) || (YandexDisk{}).Validate(cfg) != nil {
		t.Fatal("previously accepted root no longer configures a connection")
	}
	cfg.Root = ""
	d := diskFolderFixture(t, 200, func(*http.Request) (int, string) {
		return 200, fmt.Sprintf(`{"type":"dir","_embedded":{"items":[{"name":%q,"type":"dir"}]}}`, old)
	})
	page, err := d.listFolders(t.Context(), cfg, "", "")
	if err != nil || len(page.Folders) != 1 || page.Folders[0].ID != old {
		t.Fatal("historical root missing from picker", page, err)
	}
	if _, err = d.createFolder(t.Context(), cfg, "", old); !errors.Is(err, storage.ErrInvalid) {
		t.Fatal("overlength new name accepted", err)
	}
}

func TestYandexFolderPageBoundsAndMalformedUpstream(t *testing.T) {
	cfg := storage.Config{Type: "yandex_disk", Options: map[string]string{"access_token": "test-token"}}
	for _, tc := range []struct {
		name, body string
		status     int
		want       error
	}{
		{"file", `{"type":"file"}`, 200, storage.ErrNotFound},
		{"offset", `{"type":"dir","_embedded":{"offset":5,"items":[]}}`, 200, storage.ErrUnavailable},
		{"no-progress", `{"type":"dir","_embedded":{"offset":0,"total":2,"items":[]}}`, 200, storage.ErrUnavailable},
		{"oversize", strings.Repeat(" ", 129<<10), 200, storage.ErrUnavailable},
		{"denied", "", 403, storage.ErrProviderDenied},
		{"unavailable", "", 503, storage.ErrUnavailable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := diskFolderFixture(t, 200, func(*http.Request) (int, string) { return tc.status, tc.body })
			if _, err := d.listFolders(t.Context(), cfg, "", ""); !errors.Is(err, tc.want) {
				t.Fatal(err)
			}
		})
	}
}

func TestYandexFindRecordFolder(t *testing.T) {
	c := storage.Config{Type: "yandex_disk", Root: strings.Repeat("x", 249) + "/" + strings.Repeat("y", 255), Options: map[string]string{"access_token": "test-token", "user_id": "42"}}
	for _, tc := range []struct {
		second, want string
		err          error
	}{
		{canonicalOrder, movedOrder, nil}, {movedOrder, "", storage.ErrConflict},
	} {
		d := diskFolderFixture(t, 200, func(r *http.Request) (int, string) {
			q := r.URL.Query()
			if r.Method != "GET" || q.Get("path") != "disk:/"+c.Root+"/"+orderFolder {
				t.Fatal("wrong parent", q)
			}
			switch q.Get("offset") {
			case "0":
				return 200, `{"type":"dir","_embedded":{"offset":0,"total":3,"items":[{"type":"file","name":"ignore"},{"type":"dir","name":"` + movedOrder + `"}]}}`
			case "2":
				return 200, `{"type":"dir","_embedded":{"offset":2,"total":3,"items":[{"type":"dir","name":"` + tc.second + `"}]}}`
			}
			t.Fatal(q)
			return 500, ""
		})
		got, err := d.findRecordFolder(t.Context(), c, orderFolder, orderID, canonicalOrder)
		if got != tc.want || !errors.Is(err, tc.err) {
			t.Fatal(got, err)
		}
	}
}

func TestYandexFindRecordFolderRejectsExcessiveListing(t *testing.T) {
	c := storage.Config{Type: "yandex_disk", Options: map[string]string{"access_token": "test-token", "user_id": "42"}}
	d := diskFolderFixture(t, 200, func(r *http.Request) (int, string) {
		if r.Method != "GET" || r.URL.Query().Get("offset") != "0" {
			t.Fatal("unexpected listing", r.URL)
		}
		return 200, `{"type":"dir","_embedded":{"offset":0,"total":10001,"items":[{"type":"dir","name":"` + movedOrder + `"}]}}`
	})
	if got, err := d.findRecordFolder(t.Context(), c, orderFolder, orderID, canonicalOrder); got != "" || !errors.Is(err, storage.ErrUnavailable) {
		t.Fatal(got, err)
	}
}
