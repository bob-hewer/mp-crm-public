package app

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"os"
	"slices"
	"strconv"
	"testing"
	"time"

	"mpcrm/internal/config"
	testmetadata "mpcrm/internal/testutil/metadata"
)

func TestInstallationOAuthAcrossRestart(t *testing.T) {
	if os.Getenv("MPCRM_TEST_SESSION_STORAGE") != "1" {
		t.Skip("requires isolated PostgreSQL and Redis")
	}
	db := testmetadata.Database(t).Config().ConnConfig
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	const origin = "http://crm.example.com"
	for key, value := range map[string]string{
		"DB_HOST": db.Host, "DB_PORT": strconv.Itoa(int(db.Port)), "DB_USER": db.User,
		"DB_PASSWORD": db.Password, "DB_NAME": db.Database, "HTTP_ENABLED": "true",
		"HTTP_TRUSTED_ORIGIN": origin, "XDG_STATE_HOME": t.TempDir(), "METADATA_DIR": t.TempDir(),
		"STORAGE_DIR": t.TempDir(), "YANDEX_OAUTH_CLIENT_ID": "", "YANDEX_OAUTH_CLIENT_SECRET": "",
	} {
		t.Setenv(key, value)
	}
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	browser := browserIAMClient{t: t, ctx: ctx, origin: origin, client: &http.Client{Jar: jar, Timeout: 10 * time.Second}}
	const endpoint = "/api/web/admin/environment"
	var session struct{ CSRFToken string }
	for launch := range 2 {
		t.Run(fmt.Sprintf("launch_%d", launch), func(t *testing.T) {
			browser.t = t
			i, err := loadInstallation()
			if err != nil {
				t.Fatal(err)
			}
			if launch == 0 {
				if err := i.migrate(ctx, io.Discard); err != nil {
					t.Fatal(err)
				}
			}
			listener, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			i.cfg.HTTPAddress = listener.Addr().String()
			listener.Close()
			runtime, err := i.launch(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() {
				if err := runtime.stop(ctx, nil); err != nil {
					t.Error(err)
				}
			}()
			browser.base = "http://" + i.cfg.HTTPAddress
			call := browser.call
			yandexSignIn := func() bool {
				var providers []string
				call("GET", "/api/web/admin/storage/oauth", "", nil, 200, &providers)
				return slices.Contains(providers, "yandex_disk")
			}
			if launch == 0 {
				credentials, _ := json.Marshal(map[string]string{"login": "oauth-admin@example.com", "password": rand.Text()})
				const iam = "/api/web/iam/"
				call("POST", iam+"register", "", credentials, 201, nil)
				call("POST", iam+"login/challenge", "", nil, 200, &session)
				call("POST", iam+"login", session.CSRFToken, credentials, 200, &session)
				if yandexSignIn() {
					t.Fatal("Yandex sign-in available before configuring a client")
				}
				revision := call("GET", endpoint, "", nil, 200, nil).Get("ETag")
				batch := fmt.Sprintf(`{"revision":%s,"changes":[{"name":"YANDEX_OAUTH_CLIENT_ID","value":"sample-id"},{"name":"YANDEX_OAUTH_CLIENT_SECRET","value":%q}]}`, revision, rand.Text())
				call("PUT", endpoint, session.CSRFToken, []byte(batch), 200, nil)
			}
			if !yandexSignIn() {
				t.Fatal("Yandex sign-in missing after configuring a client")
			}
			var rows []config.Variable
			call("GET", endpoint, "", nil, 200, &rows)
			for _, row := range rows {
				if row.Name == "YANDEX_OAUTH_CLIENT_SECRET" && row.Source == "override" && row.Configured != nil && *row.Configured &&
					row.OAuthReady != nil && *row.OAuthReady && row.Value == nil && row.Default == nil && row.Pending == nil {
					return
				}
			}
			t.Fatal("administrator session did not see the redacted OAuth replacement")
		})
		if t.Failed() {
			break
		}
	}
}
