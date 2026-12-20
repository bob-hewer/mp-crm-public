package storageadapter

import (
	"context"
	"crypto/md5"
	"crypto/rand"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"maps"
	"math/big"
	"mime"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"mpcrm/internal/core/storage"
)

// Route the real rclone subprocess to local TLS fixtures. Every CONNECT goes
// to this listener. Neither DNS nor a live cloud credential is needed.
func googleTransferProxy(t *testing.T, binary string, h http.Handler) {
	t.Helper()
	hosts := []string{"oauth2.googleapis.com", "www.googleapis.com", "accounts.google.com"}
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	cert := &x509.Certificate{SerialNumber: big.NewInt(1), DNSNames: hosts, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign, IsCA: true, BasicConstraintsValid: true}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	tlsServer := httptest.NewUnstartedServer(h)
	tlsServer.TLS = &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}
	tlsServer.StartTLS()
	t.Cleanup(tlsServer.Close)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "CONNECT" {
			http.Error(w, "CONNECT required", 405)
			return
		}
		dst, err := net.Dial("tcp", tlsServer.Listener.Addr().String())
		if err != nil {
			t.Error(err)
			return
		}
		defer dst.Close()
		src, buf, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		defer src.Close()
		if _, err = buf.WriteString("HTTP/1.1 200 Connection established\r\n\r\n"); err != nil {
			return
		}
		if err = buf.Flush(); err != nil {
			return
		}
		done := make(chan struct{})
		go func() { defer close(done); _, _ = io.Copy(dst, buf); dst.(*net.TCPConn).CloseWrite() }()
		_, _ = io.Copy(src, dst)
		src.Close()
		<-done
	}))
	t.Cleanup(proxy.Close)
	dir := t.TempDir()
	if err = os.Symlink(binary, filepath.Join(dir, "rclone.real")); err != nil {
		t.Fatal(err)
	}
	wrapper := "#!/bin/sh\nexport HTTPS_PROXY=" + proxy.URL + "\nexec \"${0}.real\" \"$@\"\n"
	if err = os.WriteFile(filepath.Join(dir, "rclone"), []byte(wrapper), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("SSL_CERT_FILE", fixtureFile(t, string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))))
}

func TestGoogleDriveUploadWaitsOnlyForItsRoot(t *testing.T) {
	// No command should run while the upload waits. An independent root can
	// proceed immediately, where its command will fail for lack of rclone.
	t.Setenv("PATH", t.TempDir())
	c := storage.Config{Type: "google_drive", Root: "office", Options: googleOptions(t)}
	src := fixtureFile(t, "file")
	synctest.Test(t, func(t *testing.T) {
		release, err := driveUploads.acquire(t.Context(), c.Options["root_folder_id"])
		if err != nil {
			t.Fatal(err)
		}
		defer release()
		d := &GoogleDrive{}
		ctx, cancel := context.WithCancel(t.Context())
		waiting := make(chan error, 1)
		go func() { waiting <- d.Put(ctx, c, recordKey, src, 4) }()
		synctest.Wait()
		cancel()
		if err := <-waiting; !errors.Is(err, context.Canceled) {
			t.Fatal("waiting upload did not honor cancellation", err)
		}
		c.Options["root_folder_id"] = "independent-folder"
		if err := d.Put(t.Context(), c, recordKey, src, 4); !errors.Is(err, storage.ErrUnavailable) {
			t.Fatal("independent root did not reach rclone", err)
		}
	})
}

func TestGoogleDriveServiceAccountTransfersThroughRclone(t *testing.T) {
	binary, err := exec.LookPath("rclone")
	if err != nil {
		t.Skip("requires rclone executable")
	}
	t.Run("legacy", func(t *testing.T) { checkGoogleRoundTrip(t, binary, objectKey, "") })
	t.Run("record", func(t *testing.T) { checkGoogleRoundTrip(t, binary, recordKey, "") })
	t.Run("marker", func(t *testing.T) { checkGoogleRoundTrip(t, binary, markerKey, "") })
}

func TestGoogleDriveOAuthTransfersThroughRclone(t *testing.T) {
	binary, err := exec.LookPath("rclone")
	if err != nil {
		t.Skip("requires rclone executable")
	}
	for _, scope := range []string{"drive", "drive.file"} {
		t.Run(scope, func(t *testing.T) { checkGoogleRoundTrip(t, binary, recordKey, scope) })
	}
}

func checkGoogleRoundTrip(t *testing.T, binary, key, oauthScope string) {
	c := storage.Config{Type: "google_drive", Options: googleOptions(t)}
	content := "Drive fixture\x00"
	if key == markerKey {
		content = string(storage.RecordMarker(orderID))
	}
	parts := strings.Split(key, "/")
	dirs, name := parts[:len(parts)-1], parts[len(parts)-1]
	folderAtDepth := func(depth int) string {
		if depth == 0 {
			return c.Options["root_folder_id"]
		}
		return fmt.Sprintf("dir-%d", depth)
	}
	// Only the purpose directory exists before the first upload.
	created := 1
	var object map[string]any
	var tokens, reads, writes int
	var duplicate, duplicateMarker bool
	var mu sync.Mutex
	googleTransferProxy(t, binary, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		send := func(value any) {
			if err := json.NewEncoder(w).Encode(value); err != nil {
				t.Error(err)
			}
		}
		if r.URL.Path == "/token" && r.Host == "oauth2.googleapis.com" && r.Method == "POST" {
			jwt := strings.Split(r.FormValue("assertion"), ".")
			if len(jwt) != 3 || r.FormValue("grant_type") != "urn:ietf:params:oauth:grant-type:jwt-bearer" {
				http.Error(w, "bad token request", 400)
				return
			}
			claims, _ := base64.RawURLEncoding.DecodeString(jwt[1])
			var fields map[string]any
			if json.Unmarshal(claims, &fields) != nil || fields["iss"] != "example@test.iam.gserviceaccount.com" || fields["scope"] != "https://www.googleapis.com/auth/drive" {
				http.Error(w, "unexpected claims", 400)
				return
			}
			tokens++
			send(map[string]any{"access_token": "fixture-token", "token_type": "Bearer", "expires_in": 3600})
			return
		}
		if r.Host != "www.googleapis.com" || r.Header.Get("Authorization") != "Bearer fixture-token" {
			t.Errorf("unexpected Drive authorization for %s", r.Host)
			http.Error(w, "forbidden", 403)
			return
		}
		switch {
		case r.Method == "DELETE" && r.URL.Path == "/drive/v3/files/fixture-object" && object != nil:
			object = nil
			w.WriteHeader(http.StatusNoContent)
		case r.Method == "GET" && r.URL.Path == "/drive/v3/files":
			q := r.URL.Query().Get("q")
			// Even an account-wide grant must stay rooted at the selected ID.
			withinRoot := false
			for i := 0; i <= created; i++ {
				if strings.Contains(q, "'"+folderAtDepth(i)+"' in parents") {
					withinRoot = true
					break
				}
			}
			if !withinRoot || strings.Count(q, " in parents") != 1 {
				t.Error("listed outside the selected Drive folder")
				http.Error(w, "invalid parent", 400)
				return
			}
			files := []any{}
			for i, dir := range dirs[:created] {
				if strings.Contains(q, "'"+folderAtDepth(i)+"' in parents") && (!strings.Contains(q, "name=") || strings.Contains(q, "'"+dir+"'")) {
					if duplicate && i == 2 {
						files = append(files, map[string]any{"id": "duplicate", "name": dir, "mimeType": "application/vnd.google-apps.folder"})
					}
					files = append(files, map[string]any{"id": folderAtDepth(i + 1), "name": dir, "mimeType": "application/vnd.google-apps.folder"})
				}
			}
			if strings.Contains(q, "'"+folderAtDepth(len(dirs))+"' in parents") && !strings.Contains(q, "mimeType='application/vnd.google-apps.folder'") && object != nil {
				files = append(files, object)
				if duplicateMarker {
					second := maps.Clone(object)
					second["id"] = "second"
					files = append(files, second)
				}
			}
			send(map[string]any{"files": files})
		case r.Method == "POST" && r.URL.Path == "/drive/v3/files":
			var folder struct {
				Name, MimeType string
				Parents        []string
			}
			if err := json.NewDecoder(r.Body).Decode(&folder); err != nil ||
				created >= len(dirs) || folder.Name != dirs[created] || folder.MimeType != "application/vnd.google-apps.folder" ||
				len(folder.Parents) != 1 || folder.Parents[0] != folderAtDepth(created) {
				t.Errorf("unexpected Drive folder %v: %v", folder, err)
				http.Error(w, "invalid folder", 400)
				return
			}
			created++
			send(map[string]any{"id": folderAtDepth(created), "name": folder.Name, "mimeType": folder.MimeType})
		case r.Method == "POST" && r.URL.Path == "/upload/drive/v3/files" && r.URL.Query().Get("uploadType") == "multipart":
			_, opts, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if err != nil {
				t.Error(err)
				return
			}
			parts := multipart.NewReader(r.Body, opts["boundary"])
			meta, err := parts.NextPart()
			if err != nil {
				t.Error(err)
				return
			}
			var file struct {
				Name    string
				Parents []string
			}
			if err := json.NewDecoder(meta).Decode(&file); err != nil || file.Name != name ||
				len(file.Parents) != 1 || file.Parents[0] != folderAtDepth(len(dirs)) || created != len(dirs) {
				t.Errorf("incorrect object or parent %v: %v", file, err)
				return
			}
			data, err := parts.NextPart()
			if err != nil {
				t.Error(err)
				return
			}
			b, err := io.ReadAll(data)
			if err != nil || string(b) != content {
				t.Errorf("unexpected uploaded bytes: %v", err)
				return
			}
			object = map[string]any{"id": "fixture-object", "name": name, "mimeType": "application/octet-stream", "size": fmt.Sprint(len(b)), "md5Checksum": fmt.Sprintf("%x", md5.Sum(b)), "modifiedTime": time.Now().UTC().Format(time.RFC3339Nano)}
			writes++
			send(object)
		case r.Method == "GET" && r.URL.Path == "/drive/v3/files/fixture-object" && r.URL.Query().Get("alt") == "media" && object != nil:
			reads++
			http.ServeContent(w, r, name, time.Now(), strings.NewReader(content))
		default:
			t.Errorf("unexpected fixture request %s %s", r.Method, r.URL.Path)
			http.Error(w, "unimplemented", 404)
		}
	}))
	driver := GoogleDrive{}
	if oauthScope != "" {
		c.OAuth = true
		delete(c.Options, "service_account_credentials")
		c.Options["refresh_token"] = "offline"
		c.Options["user_id"] = "1001"
		driver.OAuth = func(string) (string, string, bool) { return "client", "secret", true }
		driver.transport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if r.URL.String() != googleTokenEndpoint || r.FormValue("refresh_token") != "offline" || r.Form.Has("scope") {
				t.Fatal("wrong OAuth refresh")
			}
			mu.Lock()
			tokens++
			mu.Unlock()
			return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"access_token":"fixture-token","expires_in":3600,"token_type":"Bearer","scope":"https://www.googleapis.com/auth/` + oauthScope + `"}`)), Request: r}, nil
		})
	}
	if key == markerKey {
		checkRemoteMarker(t, &driver, c)
		mu.Lock()
		if object != nil || writes != 1 {
			t.Errorf("marker remains or unexpected writes: %v, %d", object, writes)
		}
		mu.Unlock()
		if err := driver.EnsureRecordFolder(t.Context(), c, markerFolder, orderID); err != nil {
			t.Fatal(err)
		}
		mu.Lock()
		duplicateMarker = true
		mu.Unlock()
		if got, err := driver.FindMarkedFolder(t.Context(), c, orderFolder, orderID, "Прежнее название"); got != "" || !errors.Is(err, storage.ErrConflict) {
			t.Fatal("duplicate markers in Drive folder", got, err)
		}
		if err := driver.RemoveRecordMarker(t.Context(), c, markerFolder, orderID); !errors.Is(err, storage.ErrConflict) {
			t.Fatal("removed ambiguous marker", err)
		}
		mu.Lock()
		duplicateMarker = false
		duplicate = true
		mu.Unlock()
		if err := driver.EnsureRecordFolder(t.Context(), c, markerFolder, orderID); !errors.Is(err, storage.ErrConflict) {
			t.Fatal("ambiguous Drive folder", err)
		}
		return
	}
	if err := driver.Put(t.Context(), c, key, fixtureFile(t, content), storage.DefaultUploadLimit); err != nil {
		t.Fatal("Drive upload", err)
	}
	if key == recordKey {
		checkRecordFolder(t, &driver, c, "", storage.ErrNotFound)
		mu.Lock()
		duplicate = true
		mu.Unlock()
		checkRecordFolder(t, &driver, c, "", storage.ErrConflict)
		mu.Lock()
		duplicate = false
		mu.Unlock()
	}
	dst := fixtureFile(t, "old")
	if _, err := driver.Get(t.Context(), c, key, dst, storage.DefaultUploadLimit); err != nil {
		t.Fatal("Drive download", err)
	}
	for range 2 {
		if err := driver.Remove(t.Context(), c, key); err != nil {
			t.Fatal("remove Drive file", err)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if object != nil {
		t.Fatal("Drive file remains")
	}
	if tokens == 0 || writes != 1 || reads != 1 || readData(t, dst) != content {
		t.Fatalf("tokens=%d writes=%d reads=%d", tokens, writes, reads)
	}
}
