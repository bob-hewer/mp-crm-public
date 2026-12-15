package v1

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"mpcrm/internal/core/storage"
	"mpcrm/internal/core/storage/httpapi"
	"mpcrm/internal/iam"
)

type testStorageFiles struct{ purpose string }

func (f *testStorageFiles) UploadLimit() int64 { return 5 }
func (f *testStorageFiles) Upload(_ context.Context, purpose string, src io.Reader) (storage.File, error) {
	f.purpose = purpose
	b, err := io.ReadAll(src)
	return storage.File{ID: "bb27eab7-d640-47bd-9dda-e616d31d5cf2", Purpose: purpose, Size: int64(len(b)), SHA256: strings.Repeat("a", 64)}, err
}
func (f *testStorageFiles) Download(_ context.Context, purpose, id string) (storage.File, io.ReadCloser, error) {
	f.purpose = purpose
	return storage.File{ID: id, Purpose: purpose, Size: 5}, io.NopCloser(strings.NewReader("bytes")), nil
}

func TestStorageHTTPSeparatesPurposeAndAccess(t *testing.T) {
	for _, purpose := range []string{"files", "backups", "logs"} {
		for _, tc := range []struct {
			method, op, suffix, token, mime string
			permitted                       bool
			want                            int
		}{
			{"POST", "write", "", "Bearer key", "application/octet-stream", true, 201},
			{"POST", "write", "", "Bearer key", "application/octet-stream", true, 413},
			{"GET", "read", "/bb27eab7-d640-47bd-9dda-e616d31d5cf2", "Bearer key", "", true, 200},
			{"GET", "read", "/bb27eab7-d640-47bd-9dda-e616d31d5cf2", "Bearer key", "", false, 403},
			{"POST", "write", "", "Bearer key", "", true, 415}, {"POST", "write", "", "", "application/octet-stream", true, 401},
		} {
			files := new(testStorageFiles)
			api := httpapi.Public{Files: files, Allowed: func(_ context.Context, p iam.Principal, s, op string) (bool, error) {
				if p.SubjectID != "owner" || s != purpose || op != tc.op {
					t.Fatal(p, s, op)
				}
				return tc.permitted, nil
			}}
			h := NewStorageRouter(keyDecision(iam.Principal{SubjectID: "owner", KeyID: "key", KeyScopes: []string{"storage:" + purpose + ":" + tc.op}}, nil), nil, api)
			r := httptest.NewRequest(tc.method, "/storage/"+purpose+tc.suffix, strings.NewReader("bytes"))
			if tc.want == http.StatusRequestEntityTooLarge {
				r.ContentLength = files.UploadLimit() + 1
			}
			r.Header.Set("Content-Type", tc.mime)
			r.Header.Set("Authorization", tc.token)
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != tc.want || (w.Code < 300) != (files.purpose == purpose) {
				t.Fatal(purpose, tc, w.Code, w.Body.String())
			}
			if w.Code == http.StatusOK && (w.Body.String() != "bytes" || w.Header().Get("Content-Type") != "application/octet-stream") {
				t.Fatal(w.Result())
			}
		}
	}
}
func TestStorageKeyScopeCannotCrossPurposes(t *testing.T) {
	key := keyDecision(iam.Principal{SubjectID: "owner", KeyID: "key", KeyScopes: []string{"storage:files:read", "records:read"}}, nil)
	files := new(testStorageFiles)
	h := NewStorageRouter(key, nil, httpapi.Public{Files: files, Allowed: func(context.Context, iam.Principal, string, string) (bool, error) { return true, nil }})
	w := call(t, h, "GET", "/storage/backups/bb27eab7-d640-47bd-9dda-e616d31d5cf2", "Bearer key")
	if w.Code != 403 || files.purpose != "" {
		t.Fatal(w.Code)
	}
}
