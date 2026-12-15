package storageadapter

import (
	"context"
	"crypto/md5"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"mpcrm/internal/core/storage"
)

const diskOrderName = "Заказ № 1"
const diskOrderPath = orderFolder + "/" + diskOrderName
const diskOrderMarker = diskOrderPath + "/.mpcrm.json"
const diskOtherID = "9ac470ba-bab7-422d-87d7-029fb8f07417"

// Use the signed transfer protocol for markers as well as ordinary files.
// Paths here are relative to the configured connection root.
type markerDisk struct {
	firstUpload       <-chan struct{}
	changedDuringRead string
	files             map[string]string
	dirs              map[string]bool
	listing           string
	replaced          string
	writes            int
}

func (m *markerDisk) client(t *testing.T) (diskClient, storage.Config) {
	t.Helper()
	c := storage.Config{Type: "yandex_disk", Root: "work", Options: map[string]string{"access_token": "sample", "user_id": "42"}}
	tr := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		t.Helper()
		status, body := 200, ""
		q := r.URL.Query()
		key := strings.TrimPrefix(q.Get("path"), "disk:/work/")
		if r.URL.Host == "cloud-api.yandex.net" {
			if r.Header.Get("Authorization") != "OAuth sample" {
				t.Fatal("missing API token")
			}
			switch r.URL.Path {
			case "/v1/disk":
				body = `{"user":{"uid":"42"}}`
			case "/v1/disk/resources":
				switch r.Method {
				case "PUT":
					if q.Get("path") != "disk:/work" && !strings.HasPrefix(q.Get("path"), "disk:/work/") {
						t.Fatal("wrong root", q)
					}
					m.dirs[key] = true
					status = 201
				case "GET":
					if q.Has("offset") && key == orderFolder {
						body = m.listing
					} else if data, ok := m.files[key]; ok {
						body = fmt.Sprintf(`{"type":"file","size":%d,"md5":"%x","sha256":"%x"}`, len(data), md5.Sum([]byte(data)), sha256.Sum256([]byte(data)))
					} else if m.dirs[key] {
						count := 0
						for name := range m.files {
							if strings.HasPrefix(name, key+"/") {
								count++
							}
						}
						body = fmt.Sprintf(`{"type":"dir","_embedded":{"total":%d}}`, count)
					} else {
						status = 404
					}
				case "DELETE":
					data, exists := m.files[key]
					if key != diskOrderMarker || !exists || q.Get("md5") != fmt.Sprintf("%x", md5.Sum([]byte(data))) || q.Get("permanently") != "true" {
						t.Fatal("unconditional marker removal", q)
					}
					delete(m.files, key)
					status = 204
				default:
					t.Fatal("unexpected method", r.Method)
				}
			case "/v1/disk/resources/upload", "/v1/disk/resources/download":
				method := "GET"
				if strings.HasSuffix(r.URL.Path, "/upload") {
					method = "PUT"
					if key != diskOrderMarker || q.Get("overwrite") != "false" || !m.dirs[diskOrderPath] {
						t.Fatal("unsafe marker upload", q)
					}
				}
				body = fmt.Sprintf(`{"method":%q,"href":"https://transfer.disk.yandex.net/data?key=%s"}`, method, url.QueryEscape(key))
			default:
				t.Fatal("unexpected endpoint", r.URL)
			}
		} else {
			if r.URL.Host != "transfer.disk.yandex.net" || r.Header.Get("Authorization") != "" {
				t.Fatal("invalid transfer")
			}
			key = q.Get("key")
			switch r.Method {
			case "PUT":
				m.writes++
				if m.firstUpload != nil && m.writes == 1 {
					<-m.firstUpload
				}
				raw, err := io.ReadAll(r.Body)
				if err != nil || key != diskOrderMarker || string(raw) != string(storage.RecordMarker(orderID)) {
					t.Fatal(key, string(raw), err)
				}
				m.files[key] = string(raw)
				if m.replaced != "" {
					m.files[key] = m.replaced
				}
				status = 201
			case "GET":
				body = m.files[key]
				if m.changedDuringRead != "" {
					body = m.changedDuringRead
				}
			default:
				t.Fatal(r.Method)
			}
		}
		return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header), Request: r}, nil
	})
	return diskClient{transport: tr}, c
}

func TestYandexRecordMarkerLifecycle(t *testing.T) {
	for _, exists := range []bool{false, true} {
		m := markerDisk{dirs: map[string]bool{diskOrderPath: exists}, files: map[string]string{}}
		d, c := m.client(t)
		for range 2 {
			if err := d.changeRecordMarker(t.Context(), c, diskOrderPath, orderID, false); err != nil {
				t.Fatal(err)
			}
		}
		if m.writes != 1 || m.files[diskOrderMarker] != string(storage.RecordMarker(orderID)) {
			t.Fatal("missing marker", m)
		}
		m.files[diskOrderPath+"/other.txt"] = "preserved"
		for range 2 {
			if err := d.changeRecordMarker(t.Context(), c, diskOrderPath, orderID, true); err != nil {
				t.Fatal(err)
			}
		}
		if len(m.files) != 1 || m.files[diskOrderPath+"/other.txt"] != "preserved" {
			t.Fatal("incorrect deletion", m)
		}
	}
}

func TestYandexRecordMarkerOwnership(t *testing.T) {
	other := string(storage.RecordMarker(diskOtherID))
	for _, data := range []string{other, "broken", strings.Repeat("x", 257)} {
		m := markerDisk{dirs: map[string]bool{diskOrderPath: true}, files: map[string]string{diskOrderMarker: data}}
		d, c := m.client(t)
		if err := d.changeRecordMarker(t.Context(), c, diskOrderPath, orderID, false); !errors.Is(err, storage.ErrConflict) {
			t.Fatal(err)
		}
		if err := d.changeRecordMarker(t.Context(), c, diskOrderPath, orderID, true); !errors.Is(err, storage.ErrConflict) {
			t.Fatal(err)
		}
		if m.writes != 0 || m.files[diskOrderMarker] != data {
			t.Fatal("changed unknown marker")
		}
	}
	m := markerDisk{dirs: map[string]bool{diskOrderPath: true}, files: map[string]string{diskOrderPath + "/note": "other"}}
	d, c := m.client(t)
	if err := d.changeRecordMarker(t.Context(), c, diskOrderPath, orderID, false); !errors.Is(err, storage.ErrConflict) || m.writes != 0 {
		t.Fatal("occupied unmarked directory", err)
	}
	m.files = map[string]string{}
	m.replaced = other
	if err := d.changeRecordMarker(t.Context(), c, diskOrderPath, orderID, false); !errors.Is(err, storage.ErrConflict) {
		t.Fatal("lost marker race", err)
	}
}

func TestYandexFindMarkedFolder(t *testing.T) {
	body := `{"type":"dir","_embedded":{"total":4,"items":[{"type":"dir","name":"Заказ № 1"},{"type":"dir","name":"Другой"},{"type":"dir","name":"Новый"},{"type":"file","name":"misc"}]}}`
	m := markerDisk{listing: body, files: map[string]string{diskOrderMarker: string(storage.RecordMarker(orderID)), orderFolder + "/Другой/.mpcrm.json": string(storage.RecordMarker(diskOtherID))}}
	d, c := m.client(t)
	check := func(want string, wantErr error) {
		t.Helper()
		got, err := d.findMarkedFolder(t.Context(), c, orderFolder, orderID, diskOrderName)
		if got != want || !errors.Is(err, wantErr) {
			t.Fatal(got, err)
		}
	}
	check("", storage.ErrNotFound)
	m.files[orderFolder+"/Новый/.mpcrm.json"] = string(storage.RecordMarker(orderID))
	check("Новый", nil)
	m.files[orderFolder+"/Другой/.mpcrm.json"] = string(storage.RecordMarker(orderID))
	check("", storage.ErrConflict)
	m.listing = strings.Replace(body, `"total":4`, `"total":10001`, 1)
	check("", storage.ErrUnavailable)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := d.findMarkedFolder(ctx, c, orderFolder, orderID, diskOrderName); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

func TestYandexRecordMarkerGuards(t *testing.T) {
	m := markerDisk{dirs: map[string]bool{diskOrderPath: true}, files: map[string]string{diskOrderMarker: string(storage.RecordMarker(diskOtherID))}}
	d, c := m.client(t)
	// The provider metadata belongs to a different file revision. Never
	// use its deletion precondition with bytes from a newer marker.
	m.changedDuringRead = string(storage.RecordMarker(orderID))
	if err := d.changeRecordMarker(t.Context(), c, diskOrderPath, orderID, true); !errors.Is(err, storage.ErrUnavailable) {
		t.Fatal(err)
	}
	if m.files[diskOrderMarker] != string(storage.RecordMarker(diskOtherID)) {
		t.Fatal("deleted stale marker")
	}
	if err := (YandexDisk{}).Remove(t.Context(), c, diskOrderMarker); !errors.Is(err, errKey) {
		t.Fatal("ordinary removal accepted a marker", err)
	}
	for _, remove := range []bool{false, true} {
		for _, invalid := range []string{"files/../order", diskOrderPath + "/nested", "backups/Orders/order"} {
			if err := d.changeRecordMarker(t.Context(), c, invalid, orderID, remove); !errors.Is(err, storage.ErrInvalid) {
				t.Fatal(invalid, err)
			}
		}
		if err := d.changeRecordMarker(t.Context(), c, diskOrderPath, "bad", remove); !errors.Is(err, storage.ErrInvalid) {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		if err := d.changeRecordMarker(ctx, c, diskOrderPath, orderID, remove); !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
	}
	c.Options["user_id"] = "999"
	if err := d.changeRecordMarker(t.Context(), c, diskOrderPath, orderID, false); !errors.Is(err, storage.ErrInvalid) {
		t.Fatal("account mismatch", err)
	}
}

func TestYandexRecordMarkerContention(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		gate := make(chan struct{})
		m := markerDisk{dirs: map[string]bool{}, files: map[string]string{}, firstUpload: gate}
		d, c := m.client(t)
		first := make(chan error, 1)
		go func() { first <- d.changeRecordMarker(t.Context(), c, diskOrderPath, orderID, false) }()
		synctest.Wait()
		// A second attachment for the same record cannot race the pending write.
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		defer cancel()
		err := d.changeRecordMarker(ctx, c, diskOrderPath, orderID, false)
		close(gate)
		if firstErr := <-first; firstErr != nil || !errors.Is(err, context.DeadlineExceeded) || m.writes != 1 {
			t.Fatal(firstErr, err, m.writes)
		}
	})
}
