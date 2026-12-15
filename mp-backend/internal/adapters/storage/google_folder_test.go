package storageadapter

import (
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"

	"mpcrm/internal/core/storage"
)

func TestGoogleFolderProbeVerifiesMetadataAndServiceAccount(t *testing.T) {
	c := storage.Config{Type: "google_drive", Options: googleOptions(t)}
	var key map[string]string
	if err := json.Unmarshal([]byte(c.Options["service_account_credentials"]), &key); err != nil {
		t.Fatal(err)
	}
	block, _ := pem.Decode([]byte(key["private_key"]))
	priv, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	const metadata = `{"id":"folder_test-1234","mimeType":"application/vnd.google-apps.folder","driveId":"shared-drive","trashed":false,"capabilities":{"canListChildren":true}}`
	for _, tc := range []struct {
		name, body string
		status     int
		want       bool
	}{
		{"visible shared folder", metadata, 200, true}, {"missing folder", "{}", 404, false}, {"access denied", "{}", 403, false}, {"API error", "provider detail", 500, false},
		{"same name in My Drive", strings.Replace(metadata, `"shared-drive"`, `""`, 1), 200, false}, {"nonfolder", strings.Replace(metadata, "application/vnd.google-apps.folder", "application/octet-stream", 1), 200, false},
		{"trashed", strings.Replace(metadata, "false", "true", 1), 200, false}, {"cannot list", strings.Replace(metadata, "true", "false", 1), 200, false}, {"wrong identity", strings.Replace(metadata, "folder_test-1234", "other-folder", 1), 200, false},
		{"revoked key", "{}", 401, false}, {"token redirect", "", 307, false}, {"metadata redirect", "", 302, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			oauthCalls, apiCalls := 0, 0
			transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
				h := make(http.Header)
				status, body := 200, ""
				switch r.URL.Host {
				case "oauth2.googleapis.com":
					oauthCalls++
					if r.Method != "POST" || r.URL.Path != "/token" || r.Header.Get("Authorization") != "" {
						t.Fatal("unexpected token exchange")
					}
					if err := r.ParseForm(); err != nil {
						t.Fatal(err)
					}
					parts := strings.Split(r.Form.Get("assertion"), ".")
					if len(parts) != 3 || r.Form.Get("grant_type") != "urn:ietf:params:oauth:grant-type:jwt-bearer" {
						t.Fatal("missing service account assertion")
					}
					claim, err := base64.RawURLEncoding.DecodeString(parts[1])
					if err != nil {
						t.Fatal(err)
					}
					var fields map[string]any
					if json.Unmarshal(claim, &fields) != nil || fields["iss"] != key["client_email"] || fields["aud"] != key["token_uri"] || fields["sub"] != nil {
						t.Fatal("incorrect assertion identity")
					}
					signature, err := base64.RawURLEncoding.DecodeString(parts[2])
					if err != nil {
						t.Fatal(err)
					}
					sum := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
					if rsa.VerifyPKCS1v15(&priv.(*rsa.PrivateKey).PublicKey, crypto.SHA256, sum[:], signature) != nil {
						t.Fatal("wrong signing key")
					}
					h.Set("Content-Type", "application/json")
					body = `{"access_token":"synthetic-access","token_type":"Bearer","expires_in":3600}`
					if tc.name == "revoked key" {
						body = `{"error":"invalid_grant","error_description":"provider-private-detail"}`
						status = 400
					}
					if tc.name == "token redirect" {
						h.Set("Location", "https://elsewhere.invalid/token")
						status = 307
					}
				case "www.googleapis.com":
					apiCalls++
					if r.Method != "GET" || r.URL.Path != "/drive/v3/files/"+c.Options["root_folder_id"] || r.URL.Query().Get("supportsAllDrives") != "true" || r.Header.Get("Authorization") != "Bearer synthetic-access" {
						t.Fatal("incorrect shared drive lookup")
					}
					status, body = tc.status, tc.body
					if tc.name == "metadata redirect" {
						h.Set("Location", "https://elsewhere.invalid/file")
					}
				default:
					t.Fatal("unexpected request destination")
				}
				return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body)), Header: h, Request: r}, nil
			})
			err := (&GoogleDrive{transport: transport}).googleFolderAccess(t.Context(), c)
			if (err == nil) != tc.want || (err != nil && !errors.Is(err, storage.ErrUnavailable)) {
				t.Fatalf("invalid result %v", err)
			}
			wantCalls := 1
			if tc.name == "revoked key" || tc.name == "token redirect" {
				wantCalls = 0
			}
			if oauthCalls != 1 || apiCalls != wantCalls {
				t.Fatalf("calls %d/%d", oauthCalls, apiCalls)
			}
		})
	}
}

func TestGoogleFolderProbeChecksOnlyConfiguredSubfolders(t *testing.T) {
	c := storage.Config{Type: "google_drive", Root: "First/Second", Options: googleOptions(t)}
	folder := func(id string) string {
		return `{"id":"` + id + `","driveId":"shared-drive","mimeType":"application/vnd.google-apps.folder","trashed":false,"capabilities":{"canListChildren":true}}`
	}
	for _, tc := range []struct {
		name, second string
		ok           bool
	}{
		{"valid", `{"files":[` + folder("b") + `]}`, true},
		{"omitted on intermediate page", `{"files":[` + folder("b") + `]}`, true},
		{"missing", `{"files":[]}`, false},
		{"malformed cursor", `{"files":[` + folder("b") + `],"nextPageToken":42}`, false},
		{"duplicate", `{"files":[` + folder("b") + "," + folder("c") + `]}`, false},
		{"cannot list", `{"files":[` + strings.Replace(folder("b"), "true", "false", 1) + `]}`, false},
		{"incomplete search", `{"incompleteSearch":true,"files":[` + folder("b") + `]}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
				calls++
				body := ""
				switch calls {
				case 1:
					body = `{"access_token":"synthetic","token_type":"Bearer","expires_in":3600}`
				case 2:
					body = folder(c.Options["root_folder_id"])
				case 3, 4, 5:
					q := r.URL.Query()
					if r.Method != "GET" || r.URL.Path != "/drive/v3/files" || q.Get("driveId") != "shared-drive" || q.Get("corpora") != "drive" || q.Get("supportsAllDrives") != "true" || q.Get("includeItemsFromAllDrives") != "true" || q.Get("pageSize") != "2" {
						t.Fatal("unscoped folder lookup", r.URL.Path, q)
					}
					if calls == 3 {
						if !strings.Contains(q.Get("q"), "name = 'First'") || !strings.Contains(q.Get("q"), "'folder_test-1234' in parents") {
							t.Fatal("wrong first folder", q)
						}
						body = `{"files":[],"nextPageToken":"continue"}`
						if tc.name == "omitted on intermediate page" {
							body = `{"nextPageToken":"continue"}`
						}
					} else if calls == 4 {
						if q.Get("pageToken") != "continue" {
							t.Fatal("lost pagination")
						}
						body = `{"files":[` + folder("a") + `]}`
					} else {
						if !strings.Contains(q.Get("q"), "name = 'Second'") || !strings.Contains(q.Get("q"), "'a' in parents") {
							t.Fatal("wrong next folder", q)
						}
						body = tc.second
					}
				default:
					t.Fatal("unexpected provider request")
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{"Content-Type": []string{"application/json"}}, Request: r}, nil
			})
			if err := (&GoogleDrive{transport: transport}).googleFolderAccess(t.Context(), c); (err == nil) != tc.ok || calls != 5 {
				t.Fatal(err, calls)
			}
		})
	}
}
