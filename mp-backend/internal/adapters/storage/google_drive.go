package storageadapter

import (
	"context"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"net/http"
	"os/exec"
	"regexp"
	"strings"

	"mpcrm/internal/core/storage"
	"mpcrm/internal/utils/jsonutil"
)

var driveUploads pathLocks
var folderID = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,256}$`)
var serviceEmail = regexp.MustCompile(`^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+\.gserviceaccount\.com$`)

// GoogleDrive supports service accounts and installation-managed OAuth.
type GoogleDrive struct {
	OAuth     func(string) (string, string, bool)
	transport http.RoundTripper
	tokens    googleTokens
}

func (*GoogleDrive) Type() string { return "google_drive" }
func (p *GoogleDrive) Prepare(_ context.Context, c storage.Config) (storage.Config, error) {
	if c.OAuth {
		return storage.Config{}, errConfig
	}
	return prepared(c, p.Validate(c))
}

func (p *GoogleDrive) Put(ctx context.Context, c storage.Config, key, src string, limit int64) error {
	return uploadRemote(ctx, p, c, key, src, limit)
}

func (p *GoogleDrive) Get(ctx context.Context, c storage.Config, key, dst string, limit int64) (string, error) {
	return downloadRemote(ctx, p, c, key, dst, limit)
}

func (p *GoogleDrive) Probe(ctx context.Context, c storage.Config) error {
	return probe(ctx, p.Validate(c), func(ctx context.Context) error {
		if _, err := exec.LookPath("rclone"); err != nil {
			return storage.ErrUnavailable
		}
		return p.googleFolderAccess(ctx, c)
	})
}

func (p *GoogleDrive) Validate(c storage.Config) error {
	o := c.Options
	if c.OAuth {
		if c.Type == p.Type() && c.Root == "" && options(o, []string{"user_id", "refresh_token", "root_folder_id"}, nil) && validGoogleFolderID(o["root_folder_id"]) {
			return nil
		}
		return errConfig
	}
	if c.Type == p.Type() && validRoot(c.Root) && options(o, []string{"root_folder_id", "service_account_credentials"}, nil) && validGoogleFolderID(o["root_folder_id"]) && serviceCredentials(o["service_account_credentials"]) {
		return nil
	}
	return errConfig
}

func (p *GoogleDrive) Destination(c storage.Config) string {
	return destination(p.Type(), c.Options["root_folder_id"], c.Root)
}

func (p *GoogleDrive) SameCredentialTarget(old, next storage.Config) bool {
	return sameTarget(p, old, next) && old.OAuth == next.OAuth && old.Options["user_id"] == next.Options["user_id"]
}

func (p *GoogleDrive) remote(ctx context.Context, c storage.Config) (remote, error) {
	if c.OAuth {
		return p.oauthRemote(ctx, c)
	}
	opts := c.Options

	return remote{map[string]string{"type": "drive", "service_account_credentials": opts["service_account_credentials"], "root_folder_id": opts["root_folder_id"], "scope": "drive", "skip_shortcuts": "true"}, c.Root}, nil
}

func serviceCredentials(raw string) bool {
	data, err := jsonutil.ParseObject([]byte(raw))
	if err != nil {
		return false
	}
	// rclone passes this blob to Google's auth library. Accept only the service
	// account schema and Google's token endpoint, never external-account sources.
	for k, v := range data {
		switch k {
		case "type", "project_id", "private_key_id", "private_key", "client_email", "client_id", "auth_uri", "token_uri", "auth_provider_x509_cert_url", "client_x509_cert_url", "universe_domain":
			if _, ok := v.(string); !ok {
				return false
			}
		default:
			return false
		}
	}
	if data["type"] != "service_account" || data["token_uri"] != googleTokenEndpoint {
		return false
	}
	if domain, ok := data["universe_domain"]; ok && domain != "googleapis.com" {
		return false
	}
	email, _ := data["client_email"].(string)
	if !serviceEmail.MatchString(email) {
		return false
	}
	key, _ := data["private_key"].(string)
	block, rest := pem.Decode([]byte(key))
	if block == nil || block.Type != "PRIVATE KEY" || len(strings.TrimSpace(string(rest))) != 0 {
		return false
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return false
	}
	_, ok := parsed.(*rsa.PrivateKey)
	return ok
}
