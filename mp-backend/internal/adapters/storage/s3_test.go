package storageadapter

import (
	"bytes"
	"crypto/md5"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"

	"mpcrm/internal/core/storage"
)

// This fixture implements the single-object requests and prefix listing used in
// this test. It checks path-style addressing and signed requests, not AWS IAM.
func TestS3SignedTransfersThroughRclone(t *testing.T) {
	if _, err := exec.LookPath("rclone"); err != nil {
		t.Skip("requires rclone executable")
	}
	const target = "/test-bucket/office/" + objectKey
	var mu sync.Mutex
	var data []byte
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if !strings.HasPrefix(r.Header.Get("Authorization"), "AWS4-HMAC-SHA256 Credential=fixture-key/") {
			http.Error(w, "unsigned request", 403)
			return
		}
		switch {
		case r.Method == "GET" && r.URL.Path == "/test-bucket":
			w.Header().Set("Content-Type", "application/xml")
			contents := ""
			if data != nil && r.URL.Query().Get("prefix") == "office/files/" {
				contents = fmt.Sprintf(`<Contents><Key>office/%s</Key><LastModified>2020-01-01T00:00:00Z</LastModified><ETag>"%x"</ETag><Size>%d</Size><StorageClass>STANDARD</StorageClass></Contents>`, objectKey, md5.Sum(data), len(data))
			}
			fmt.Fprintf(w, `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>test-bucket</Name><IsTruncated>false</IsTruncated>%s</ListBucketResult>`, contents)
		case r.URL.Path == target && r.Method == "DELETE":
			data = nil
			w.WriteHeader(http.StatusNoContent)
		case r.URL.Path == target && r.Method == "PUT":
			var err error
			data, err = io.ReadAll(r.Body)
			if err != nil {
				t.Error(err)
			}
			w.Header().Set("ETag", fmt.Sprintf(`"%x"`, md5.Sum(data)))
		case r.URL.Path == target && (r.Method == "HEAD" || r.Method == "GET") && data != nil:
			w.Header().Set("ETag", fmt.Sprintf(`"%x"`, md5.Sum(data)))
			http.ServeContent(w, r, "object", time.Unix(1, 0), bytes.NewReader(data))
		default:
			http.Error(w, "missing", 404)
		}
	}))
	t.Cleanup(server.Close)
	t.Setenv("SSL_CERT_FILE", fixtureFile(t, string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}))))
	c := storage.Config{Type: "s3", Root: "office", Options: map[string]string{"bucket": "test-bucket", "region": "eu-central-1", "endpoint": server.URL, "access_key_id": "fixture-key", "secret_access_key": "sample-secret"}}
	d := S3{}
	if err := d.Probe(t.Context(), c); err != nil {
		t.Fatalf("S3 list: %v", err)
	}
	src := fixtureFile(t, "fixture bytes\x00")
	if err := d.Put(t.Context(), c, objectKey, src, storage.DefaultUploadLimit); err != nil {
		t.Fatalf("S3 upload: %v", err)
	}
	dst := fixtureFile(t, "old")
	if _, err := d.Get(t.Context(), c, objectKey, dst, storage.DefaultUploadLimit); err != nil {
		t.Fatalf("S3 download: %v", err)
	}
	if got := readData(t, dst); got != "fixture bytes\x00" {
		t.Fatal("incorrect content")
	}
	for range 2 {
		if err := d.Remove(t.Context(), c, objectKey); err != nil {
			t.Fatal("remove S3 file", err)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if data != nil {
		t.Fatal("S3 file remains")
	}
}
