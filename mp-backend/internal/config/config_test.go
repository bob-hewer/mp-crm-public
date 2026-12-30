package config

import (
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

const credentials = "DB_USER=app\nDB_PASSWORD='file value!$'\nDB_NAME=crm\nREDIS_PASSWORD=cache\n"

func cleanEnvironment(t *testing.T) {
	t.Helper()
	for _, key := range strings.Fields(`
		DB_HOST DB_PORT DB_USER DB_PASSWORD DB_NAME POSTGRES_PORT REDIS_HOST REDIS_PORT REDIS_PASSWORD
		HTTP_ENABLED HTTP_HOST HTTP_PORT HTTP_TRUSTED_ORIGIN HTTP_TRUSTED_PROXY WORKFLOW_HTTP_ORIGINS
		MP_CRM_HOST MPCRM_ENV_FILE STORAGE_DIR MAX_UPLOAD_SIZE_MIB MP_EXPRESSION_MAX_HOPS METADATA_DIR SESSION_TTL_MINUTES
		MP_KANBAN_IN_REQUIRED MP_KANBAN_OUT_REQUIRED MP_KANBAN_IN_COND MP_KANBAN_OUT_COND MP_KANBAN_IN_AUTO MP_KANBAN_OUT_AUTO MP_KANBAN_TRANS SESSION_IDLE_MINUTES SESSION_SLIDING_EXPIRATION LOGIN_ACCOUNT_ATTEMPTS LOGIN_IP_INITIAL_ATTEMPTS
		LOGIN_IP_AFTER_HOUR_ATTEMPTS LOGIN_IP_AFTER_DAY_ATTEMPTS GOOGLE_OAUTH_CLIENT_ID GOOGLE_OAUTH_CLIENT_SECRET
		YANDEX_OAUTH_CLIENT_ID YANDEX_OAUTH_CLIENT_SECRET`) {
		t.Setenv(key, "")
		if err := os.Unsetenv(key); err != nil {
			t.Fatal(err)
		}
	}
	t.Chdir(t.TempDir())
}

func TestExpressionMaxHops(t *testing.T) {
	cleanEnvironment(t)
	writeFile(t, "settings", credentials)
	for _, value := range []string{"0", "4", "-1", "2.5", ""} {
		t.Setenv("MP_EXPRESSION_MAX_HOPS", value)
		cfg, err := Load("settings")
		if value == "4" || value == "0" {
			if err != nil || strconv.Itoa(cfg.ExpressionMaxHops) != value {
				t.Fatal(value, err)
			}
		} else if err == nil {
			t.Fatal("accepted invalid depth", value)
		}
	}
}

func TestWorkflowHTTPOrigins(t *testing.T) {
	cleanEnvironment(t)
	writeFile(t, "fixture.env", credentials)
	if cfg, err := Load("fixture.env"); err != nil || len(cfg.WorkflowHTTPOrigins) != 0 {
		t.Fatal("default direct access", err)
	}
	t.Setenv("WORKFLOW_HTTP_ORIGINS", "https://api.example.org, https://cloud.example.org")
	cfg, err := Load("fixture.env")
	if err != nil || len(cfg.WorkflowHTTPOrigins) != 2 || !cfg.WorkflowHTTPOrigins.Allows("https://api.example.org", "https://api.example.org/records") || cfg.WorkflowHTTPOrigins.Allows("https://api.example.org", "https://cloud.example.org/records") {
		t.Fatal("origin selection", err)
	}
	for _, bad := range []string{"http://api.example.org", "https://localhost", "https://api.example.org/records", "https://api.example.org?query", "https://host@api.example.org", "https://api.example.org:8443", "https://127.0.0.1"} {
		t.Setenv("WORKFLOW_HTTP_ORIGINS", bad)
		if _, err := Load("fixture.env"); err == nil {
			t.Error("accepted invalid origin", bad)
		}
	}
}

func writeFile(t *testing.T, path, contents string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(contents), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestReadFileWithoutExportingSecrets(t *testing.T) {
	cleanEnvironment(t)
	writeFile(t, "settings", credentials)
	if _, err := Load("settings"); err != nil {
		t.Error(err)
	}
	if _, ok := os.LookupEnv("DB_PASSWORD"); ok {
		t.Error("Load set a password in the process environment")
	}
}

func TestMalformedFileRedactsSource(t *testing.T) {
	cleanEnvironment(t)
	writeFile(t, "malformed", credentials+"BAD_KEY='sensitive-value-must-be-redacted\n")
	_, err := Load("malformed")
	if err == nil || strings.Contains(err.Error(), "sensitive-value") {
		t.Fatal("Load must reject malformed dotenv without returning its contents")
	}
}

func TestExplicitFileRequired(t *testing.T) {
	cleanEnvironment(t)
	writeFile(t, "available", credentials)
	t.Setenv("MPCRM_ENV_FILE", "absent")
	if _, err := Load(""); err == nil || !strings.Contains(err.Error(), "absent") {
		t.Fatal("missing explicit file must be reported")
	}
	if _, err := Load("available"); err != nil {
		t.Fatalf("explicit argument should take precedence over MPCRM_ENV_FILE: %v", err)
	}
}

func TestUploadSizeMiB(t *testing.T) {
	cleanEnvironment(t)
	writeFile(t, "settings", credentials)
	cfg, err := Load("settings")
	if err != nil || cfg.MaxUploadBytes != 200<<20 {
		t.Fatal(cfg.MaxUploadBytes, err)
	}
	writeFile(t, "settings", credentials+"MAX_UPLOAD_SIZE_MIB=500\n")
	cfg, err = Load("settings")
	if err != nil || cfg.MaxUploadBytes != 500<<20 {
		t.Fatal(cfg.MaxUploadBytes, err)
	}
	t.Setenv("MAX_UPLOAD_SIZE_MIB", "1")
	cfg, err = Load("settings")
	if err != nil || cfg.MaxUploadBytes != 1<<20 {
		t.Fatal(cfg.MaxUploadBytes, err)
	}
	for _, v := range []string{"", "0", "-1", "1.5", "8589934592", "18446744073709551616"} {
		t.Setenv("MAX_UPLOAD_SIZE_MIB", v)
		if _, err = Load("settings"); err == nil || !strings.Contains(err.Error(), "MAX_UPLOAD_SIZE_MIB") {
			t.Fatalf("%q: %v", v, err)
		}
	}
}

func TestDefaultsAndProcessOverrides(t *testing.T) {
	cleanEnvironment(t)
	writeFile(t, "settings", credentials)
	t.Setenv("MPCRM_ENV_FILE", "settings")
	t.Setenv("POSTGRES_PORT", "15432")
	cfg, err := Load("")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Postgres != (PostgresConfig{Host: "db", Port: 5432, Database: "crm", User: "app", Password: "file value!$"}) ||
		cfg.Redis != (RedisConfig{Host: "redis", Port: 6379, Password: "cache"}) || cfg.HTTPEnabled || cfg.HTTPAddress != "" {
		t.Fatal("file values or network defaults were lost")
	}

	for k, v := range map[string]string{
		"DB_HOST": "p.example", "DB_PORT": "5543", "DB_USER": "other", "DB_NAME": "override", "DB_PASSWORD": " process$ ",
		"REDIS_HOST": "2001:db8::1", "REDIS_PORT": "6378", "REDIS_PASSWORD": "process",
		"HTTP_ENABLED": "true", "HTTP_HOST": "::1", "HTTP_PORT": "4000",
	} {
		t.Setenv(k, v)
	}
	cfg, err = Load("")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Postgres != (PostgresConfig{Host: "p.example", Port: 5543, Database: "override", User: "other", Password: " process$ "}) ||
		cfg.Redis != (RedisConfig{Host: "2001:db8::1", Port: 6378, Password: "process"}) || cfg.HTTPAddress != "[::1]:3200" {
		t.Fatal("process overrides lost or trimmed")
	}
}

func TestCheckoutDotenv(t *testing.T) {
	cleanEnvironment(t)
	if err := os.Mkdir("mp-backend", 0700); err != nil {
		t.Fatal(err)
	}
	writeFile(t, "mp-backend/go.mod", "module mpcrm\n")
	writeFile(t, ".env", credentials)
	writeFile(t, "mp-backend/.env", "BAD_KEY='unterminated\n")
	for _, dir := range []string{".", "mp-backend"} {
		t.Run(dir, func(t *testing.T) {
			t.Chdir(dir)
			cfg, err := Load("")
			if err != nil || cfg.Postgres.User != "app" {
				t.Fatalf("expected checkout settings: %v", err)
			}
		})
	}
	if err := os.Remove(".env"); err != nil {
		t.Fatal(err)
	}
	t.Chdir("mp-backend")
	for k, v := range map[string]string{"DB_USER": "app", "DB_PASSWORD": "db", "DB_NAME": "crm", "REDIS_PASSWORD": "redis"} {
		t.Setenv(k, v)
	}
	if _, err := Load(""); err != nil {
		t.Fatalf("module-local .env interfered with process config: %v", err)
	}
}

// A program launched elsewhere should never consume credentials from an unrelated .env.
func TestOutsideCheckoutUsesEnvironment(t *testing.T) {
	cleanEnvironment(t)
	writeFile(t, ".env", "BAD_KEY='unterminated\n")
	t.Setenv("DB_USER", "user")
	t.Setenv("DB_NAME", "db")
	t.Setenv("DB_PASSWORD", "pw")
	t.Setenv("REDIS_PASSWORD", "pw")
	if _, err := Load(""); err != nil {
		t.Fatal(err)
	}
}

func TestInvalidSettingsNameOnly(t *testing.T) {
	for _, tc := range []struct{ key, value string }{
		{"DB_USER", ""}, {"DB_NAME", ""}, {"DB_PASSWORD", ""}, {"REDIS_PASSWORD", ""},
		{"STORAGE_DIR", "relative-dir"}, {"DB_HOST", ""}, {"REDIS_HOST", "redis:9090"}, {"HTTP_ENABLED", "sensitive-value-must-be-redacted"},
		{"DB_PORT", "0"}, {"DB_PORT", "-1"}, {"REDIS_PORT", "65536"},
	} {
		t.Run(tc.key, func(t *testing.T) {
			cleanEnvironment(t)
			writeFile(t, "settings", credentials)
			t.Setenv(tc.key, tc.value)
			_, err := Load("settings")
			if err == nil || !strings.Contains(err.Error(), tc.key) || strings.Contains(err.Error(), "sensitive-value") {
				t.Fatalf("expected validation error naming only %s", tc.key)
			}
		})
	}
}

func TestCheckoutCanItselfBeNamedMPBackend(t *testing.T) {
	cleanEnvironment(t)
	if err := os.MkdirAll("mp-backend/mp-backend", 0700); err != nil {
		t.Fatal(err)
	}
	t.Chdir("mp-backend")
	writeFile(t, "mp-backend/go.mod", "module mpcrm\n")
	writeFile(t, ".env", credentials)
	if _, err := Load(""); err != nil {
		t.Fatal(err)
	}
}

func TestDisabledHTTPDoesNotValidateUnusedWebSettings(t *testing.T) {
	cleanEnvironment(t)
	writeFile(t, "settings", credentials)
	t.Setenv("HTTP_HOST", "not a host")
	t.Setenv("HTTP_TRUSTED_ORIGIN", "not an origin")
	t.Setenv("HTTP_TRUSTED_PROXY", "not a proxy")
	t.Setenv("HTTP_PORT", "-1")
	cfg, err := Load("settings")
	if err != nil || cfg.HTTPEnabled || cfg.HTTPTrustedOrigin != "" || cfg.HTTPAddress != "" {
		t.Fatal("CLI-only daemon must ignore web settings", err)
	}
}

func TestEnabledHTTPOrigin(t *testing.T) {
	for _, tc := range []struct{ name, host, port, origin, want string }{
		{"development defaults", "", "", "", "http://localhost:3200"},
		{"published address", "crm.test", "3433", "", "http://crm.test:3433"},
		{"standard port", "crm.test", "80", "", "http://crm.test"},
		{"ephemeral publication", "crm.test", "0", "", ""},
		{"TLS override with ephemeral publication", "crm.test", "0", "https://crm.example:8443", "https://crm.example:8443"},
		{"TLS at default port", "", "", "https://CRM.example:443", "https://crm.example"},
		{"IPv6", "", "", "http://[::1]:4000", "http://[::1]:4000"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cleanEnvironment(t)
			writeFile(t, "settings", credentials)
			t.Setenv("HTTP_ENABLED", "true")
			for key, v := range map[string]string{"HTTP_PORT": tc.port, "MP_CRM_HOST": tc.host, "HTTP_TRUSTED_ORIGIN": tc.origin} {
				if v != "" {
					t.Setenv(key, v)
				}
			}
			cfg, err := Load("settings")
			if err != nil || !cfg.HTTPEnabled || cfg.HTTPAddress != "127.0.0.1:3200" || cfg.HTTPTrustedOrigin != tc.want {
				t.Fatalf("got origin %q, address %q, err %v", cfg.HTTPTrustedOrigin, cfg.HTTPAddress, err)
			}
		})
	}
}

func TestEnabledHTTPRejectsInvalidConfiguration(t *testing.T) {
	for _, tc := range []struct{ key, value string }{
		{"HTTP_HOST", "http://localhost"}, {"MP_CRM_HOST", "example.com:8080"}, {"HTTP_PORT", "65536"},
		{"HTTP_TRUSTED_ORIGIN", "*"}, {"HTTP_TRUSTED_ORIGIN", "ftp://crm.test"}, {"HTTP_TRUSTED_ORIGIN", "https://crm.test/extra"},
		{"HTTP_TRUSTED_ORIGIN", "https://user:sensitive-value@crm.test"}, {"HTTP_TRUSTED_ORIGIN", "https://crm.test?#frag"},
		{"HTTP_TRUSTED_ORIGIN", "https://crm.test:0"}, {"HTTP_TRUSTED_ORIGIN", "http://crm.test:"},
		{"HTTP_TRUSTED_ORIGIN", "https://[crm.test]"}, {"HTTP_TRUSTED_ORIGIN", "http://::1"},
	} {
		t.Run(tc.key, func(t *testing.T) {
			cleanEnvironment(t)
			writeFile(t, "settings", credentials)
			t.Setenv("HTTP_ENABLED", "true")
			t.Setenv(tc.key, tc.value)
			_, err := Load("settings")
			if err == nil || !strings.Contains(err.Error(), tc.key) || strings.Contains(err.Error(), "sensitive-value") {
				t.Fatalf("expected a safe configuration error naming %s", tc.key)
			}
		})
	}
}

func TestSessionSettings(t *testing.T) {
	cleanEnvironment(t)
	if err := os.Mkdir("mp-backend", 0700); err != nil {
		t.Fatal(err)
	}
	writeFile(t, "mp-backend/go.mod", "module mpcrm\n")
	check := func(ttl, idle time.Duration, sliding bool) {
		t.Helper()
		cfg, err := Load("")
		if err != nil {
			t.Fatal(err)
		}
		if cfg.SessionTTL != ttl || cfg.SessionIdleTimeout != idle || cfg.SessionSlidingExpiration != sliding {
			t.Fatalf("session TTL/idle/sliding: got %v/%v/%t, want %v/%v/%t", cfg.SessionTTL, cfg.SessionIdleTimeout, cfg.SessionSlidingExpiration, ttl, idle, sliding)
		}
	}
	writeFile(t, ".env", credentials)
	check(24*time.Hour, time.Hour, true)
	writeFile(t, ".env", credentials+"SESSION_TTL_MINUTES=750\nSESSION_IDLE_MINUTES=75\nSESSION_SLIDING_EXPIRATION=false\n")
	check(750*time.Minute, 75*time.Minute, false)
	t.Setenv("SESSION_TTL_MINUTES", "360")
	t.Setenv("SESSION_IDLE_MINUTES", "0")
	t.Setenv("SESSION_SLIDING_EXPIRATION", "true")
	check(6*time.Hour, 0, true)
	// The greatest integral number of representable minutes is inclusive.
	maxMinutes := math.MaxInt64 / int64(time.Minute)
	t.Setenv("SESSION_TTL_MINUTES", strconv.FormatInt(maxMinutes, 10))
	check(time.Duration(maxMinutes)*time.Minute, 0, true)
}

func TestSessionSettingsValidation(t *testing.T) {
	tooManyMinutes := strconv.FormatInt(math.MaxInt64/int64(time.Minute)+1, 10)
	for _, tc := range []struct{ key, value string }{
		{"SESSION_TTL_MINUTES", "0"}, {"SESSION_TTL_MINUTES", "-2"}, {"SESSION_TTL_MINUTES", "24h"},
		{"SESSION_TTL_MINUTES", "1.5"}, {"SESSION_TTL_MINUTES", "+10"}, {"SESSION_TTL_MINUTES", "1_000"},
		{"SESSION_TTL_MINUTES", tooManyMinutes}, {"SESSION_TTL_MINUTES", "999999999999999999999999"},
		{"SESSION_IDLE_MINUTES", "-1"}, {"SESSION_IDLE_MINUTES", "invalid-sensitive-value"}, {"SESSION_IDLE_MINUTES", tooManyMinutes},
		{"SESSION_SLIDING_EXPIRATION", "invalid-sensitive-value"}, {"SESSION_SLIDING_EXPIRATION", ""},
		{"SESSION_TTL_MINUTES", ""}, {"SESSION_IDLE_MINUTES", ""},
	} {
		t.Run(tc.key+"="+tc.value, func(t *testing.T) {
			cleanEnvironment(t)
			writeFile(t, "settings", credentials+"SESSION_TTL_MINUTES=60\nSESSION_IDLE_MINUTES=1\nSESSION_SLIDING_EXPIRATION=true\n")
			t.Setenv(tc.key, tc.value)
			_, err := Load("settings")
			if err == nil || !strings.Contains(err.Error(), tc.key) || strings.Contains(err.Error(), "sensitive-value") {
				t.Fatalf("expected validation error naming only %s", tc.key)
			}
		})
	}
}

func TestMetadataDirectory(t *testing.T) {
	cleanEnvironment(t)
	writeFile(t, "settings", credentials+"METADATA_DIR=/configured/instance\n")
	check := func(want string) {
		t.Helper()
		got, err := Load("settings")
		if err != nil || got.MetadataDir != want {
			t.Fatalf("metadata directory = %q, want %q (error %v)", got.MetadataDir, want, err)
		}
	}
	check("/configured/instance")
	t.Setenv("METADATA_DIR", "/overridden/instance")
	check("/overridden/instance")

	t.Setenv("METADATA_DIR", "")
	if err := os.Mkdir("mp-backend", 0700); err != nil {
		t.Fatal(err)
	}
	writeFile(t, "mp-backend/go.mod", "module mpcrm\n")
	// The integration image uses its mounted instance directory even inside a checkout.
	if _, err := os.Stat("/data/mpcrm"); err == nil {
		check("/data/mpcrm/custom/metadata")
	} else if os.IsNotExist(err) {
		cwd, err := os.Getwd()
		if err != nil {
			t.Fatal(err)
		}
		check(filepath.Join(cwd, "mpcrm-data", "custom", "metadata"))
	} else {
		t.Fatal(err)
	}
}

func TestTrustedLoginProxySetting(t *testing.T) {
	for _, tc := range []struct {
		raw   string
		valid bool
	}{
		{"", true}, {"proxy", true}, {"192.0.2.1", true}, {"2001:db8::1", true},
		{"192.0.2.0/24", false}, {"*", false}, {"fe80::1%eth0", false}, {"proxy:8080", false}, {"proxy,other", false},
	} {
		t.Run(tc.raw, func(t *testing.T) {
			cleanEnvironment(t)
			writeFile(t, "settings", credentials)
			t.Setenv("HTTP_ENABLED", "true")
			t.Setenv("HTTP_TRUSTED_PROXY", tc.raw)
			c, err := Load("settings")
			if tc.valid {
				if err != nil || c.HTTPTrustedProxy != tc.raw {
					t.Fatal(c.HTTPTrustedProxy, err)
				}
			} else if err == nil || !strings.Contains(err.Error(), "HTTP_TRUSTED_PROXY") {
				t.Fatal("invalid proxy accepted", tc.raw, err)
			}
		})
	}
}

func TestInstallationVariablesIncludeOnlyApplicationInputs(t *testing.T) {
	cleanEnvironment(t)
	writeFile(t, "settings", credentials+"DB_PORT=5436\nHTTP_ENABLED=1\nMP_CRM_HOST=crm.test\nHTTP_PORT=8080\nHTTP_TRUSTED_ORIGIN=\nSSL_CERT_FILE=/unused\nCOMPOSE_FILE=host.yaml\nPOSTGRES_PORT=15432\n")
	t.Setenv("MPCRM_ENV_FILE", "settings")
	t.Setenv("COMPOSE_PROJECT_NAME", "sample")
	t.Setenv("MP_CRM_IMAGE_TAG", "sample-tag")
	t.Setenv("REDIS_PUBLISH_PORT", "0")
	t.Setenv("SSL_CERT_FILE", "/certs/trusted.pem")
	cfg, err := Load("")
	if err != nil {
		t.Fatal(err)
	}
	rows := map[string]Variable{}
	for _, row := range cfg.Environment("/var/lib/mpcrm") {
		rows[row.Name] = row
	}
	for _, name := range strings.Fields(`
		DB_NAME DB_HOST DB_PORT DB_USER DB_PASSWORD REDIS_HOST REDIS_PORT REDIS_PASSWORD
		HTTP_ENABLED HTTP_HOST HTTP_PORT HTTP_TRUSTED_ORIGIN HTTP_TRUSTED_PROXY MP_CRM_HOST
		STORAGE_DIR MAX_UPLOAD_SIZE_MIB MP_EXPRESSION_MAX_HOPS METADATA_DIR SESSION_TTL_MINUTES SESSION_IDLE_MINUTES
		MP_KANBAN_IN_REQUIRED MP_KANBAN_OUT_REQUIRED MP_KANBAN_IN_COND MP_KANBAN_OUT_COND MP_KANBAN_IN_AUTO MP_KANBAN_OUT_AUTO MP_KANBAN_TRANS SESSION_SLIDING_EXPIRATION LOGIN_ACCOUNT_ATTEMPTS LOGIN_IP_INITIAL_ATTEMPTS
		LOGIN_IP_AFTER_HOUR_ATTEMPTS LOGIN_IP_AFTER_DAY_ATTEMPTS WORKFLOW_HTTP_ORIGINS
		GOOGLE_OAUTH_CLIENT_ID GOOGLE_OAUTH_CLIENT_SECRET YANDEX_OAUTH_CLIENT_ID YANDEX_OAUTH_CLIENT_SECRET
		MPCRM_ENV_FILE XDG_STATE_HOME XDG_RUNTIME_DIR SSL_CERT_FILE SSL_CERT_DIR`) {
		if rows[name].Apply == "" {
			t.Errorf("missing installation setting or apply method for %s", name)
		}
	}
	for _, name := range strings.Fields(`
		COMPOSE_PROJECT_NAME COMPOSE_FILE MP_CRM_IMAGE_REPOSITORY MP_CRM_IMAGE_TAG
		POSTGRES_PORT REDIS_PUBLISH_PORT`) {
		if _, displayed := rows[name]; displayed {
			t.Errorf("deployment-only variable %s reached the application catalog", name)
		}
	}
	for k, want := range map[string]string{
		"MPCRM_ENV_FILE": "settings", "SSL_CERT_FILE": "/certs/trusted.pem",
		"MP_CRM_HOST": "crm.test", "HTTP_PORT": "8080",
		"HTTP_TRUSTED_ORIGIN": "http://crm.test:8080", "HTTP_ENABLED": "true", "STORAGE_DIR": "/var/lib/mpcrm/storage-data",
		"MP_EXPRESSION_MAX_HOPS": "2", "MAX_UPLOAD_SIZE_MIB": "200", "SESSION_TTL_MINUTES": "1440", "LOGIN_ACCOUNT_ATTEMPTS": "10",
	} {
		if rows[k].Value == nil || *rows[k].Value != want {
			t.Errorf("unexpected effective %s", k)
		}
	}
	if rows["HTTP_TRUSTED_ORIGIN"].Source != "default" || rows["MAX_UPLOAD_SIZE_MIB"].Unit != "MiB" ||
		rows["SESSION_IDLE_MINUTES"].Unit != "minutes" || rows["LOGIN_IP_INITIAL_ATTEMPTS"].Unit != "attempts" ||
		rows["HTTP_PORT"].Apply != "address" || rows["MP_CRM_HOST"].Apply != "address" || rows["HTTP_TRUSTED_ORIGIN"].Apply != "address" {
		t.Fatal("missing units, source or browser origin semantics")
	}
}

func TestOAuthVariablesUseInstallationSourcesAndOnlyReportSecretPresence(t *testing.T) {
	cleanEnvironment(t)
	writeFile(t, "settings", credentials+"GOOGLE_OAUTH_CLIENT_ID=original\nGOOGLE_OAUTH_CLIENT_SECRET=private\n")
	t.Setenv("GOOGLE_OAUTH_CLIENT_ID", "active")
	cfg, err := Load("settings")
	if err != nil {
		t.Fatal(err)
	}
	rows := map[string]Variable{}
	for _, row := range cfg.Environment("/state") {
		rows[row.Name] = row
	}
	id := rows["GOOGLE_OAUTH_CLIENT_ID"]
	if id.Source != "process" || id.Value == nil || *id.Value != "active" || id.Apply != "live" {
		t.Fatal("missing active Google identifier")
	}
	secret := rows["GOOGLE_OAUTH_CLIENT_SECRET"]
	if secret.Source != "file" || secret.Configured == nil || !*secret.Configured || secret.Value != nil || secret.Default != nil || secret.Pending != nil {
		t.Fatal("Google secret should only report its presence")
	}
	if row := rows["YANDEX_OAUTH_CLIENT_SECRET"]; row.Source != "default" || row.Configured == nil || *row.Configured {
		t.Fatal("Yandex OAuth must be optional")
	}
}

func TestInstallationVariablesDistinguishDerivedDefaultsFromOverrides(t *testing.T) {
	cleanEnvironment(t)
	writeFile(t, "settings", credentials+
		"HTTP_ENABLED=true\nMP_CRM_HOST=crm.test\nHTTP_PORT=80\nHTTP_TRUSTED_ORIGIN=https://crm.test\n"+
		"SESSION_TTL_MINUTES=0090\nMETADATA_DIR=/custom\nSTORAGE_DIR=/files\n")
	cfg, err := Load("settings")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range cfg.Environment("/state") {
		var fallback, active string
		switch row.Name {
		case "HTTP_TRUSTED_ORIGIN":
			if row.Apply != "address" {
				t.Error("explicit trusted origin requires a sign-in on the prepared address")
			}
			fallback, active = "http://crm.test", "https://crm.test"
		case "MP_CRM_HOST", "HTTP_PORT":
			if row.Apply != "restart" {
				t.Errorf("%s cannot change an explicit trusted origin", row.Name)
			}
			continue
		case "SESSION_TTL_MINUTES":
			fallback, active = "1440", "90"
		case "STORAGE_DIR":
			fallback, active = "/state/storage-data", "/files"
		case "METADATA_DIR":
			fallback, active = "/state/custom/metadata", "/custom"
			if _, err := os.Stat("/data/mpcrm"); err == nil {
				fallback = "/data/mpcrm/custom/metadata"
			}
		default:
			continue
		}
		if row.Source != "file" || *row.Default != fallback || *row.Value != active {
			t.Errorf("wrong default or active value for %s", row.Name)
		}
	}
}

func TestKanbanRuleSwitches(t *testing.T) {
	cleanEnvironment(t)
	writeFile(t, "settings", credentials)
	current, err := OpenSettings("settings", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	revision, rows := current.Environment()
	defaults := map[string]string{"MP_KANBAN_IN_REQUIRED": "true", "MP_KANBAN_OUT_REQUIRED": "false", "MP_KANBAN_IN_COND": "true", "MP_KANBAN_OUT_COND": "false", "MP_KANBAN_IN_AUTO": "true", "MP_KANBAN_OUT_AUTO": "false", "MP_KANBAN_TRANS": "false"}
	for _, record := range rows {
		if want, ok := defaults[record.Name]; ok && record.Editable && record.Apply == "restart" && *record.Value == want && *record.Default == want {
			delete(defaults, record.Name)
		}
	}
	if len(defaults) != 0 {
		t.Fatal("missing editable switches", defaults)
	}
	if _, _, err := current.Prepare(revision, []Change{{Name: "MP_KANBAN_IN_COND", Value: new("1")}}); err == nil {
		t.Fatal("accepted non-boolean")
	}
	next, restart, err := current.Prepare(revision, []Change{{Name: "MP_KANBAN_IN_REQUIRED", Value: new("false")}, {Name: "MP_KANBAN_OUT_REQUIRED", Value: new("true")}, {Name: "MP_KANBAN_IN_COND", Value: new("false")}, {Name: "MP_KANBAN_OUT_COND", Value: new("true")}, {Name: "MP_KANBAN_TRANS", Value: new("true")}})
	if err != nil || !restart {
		t.Fatal(restart, err)
	}
	_, rows = next.Environment()
	for _, record := range rows {
		if (record.Name == "MP_KANBAN_IN_REQUIRED" || record.Name == "MP_KANBAN_IN_COND") && *record.Value != "false" || (record.Name == "MP_KANBAN_OUT_REQUIRED" || record.Name == "MP_KANBAN_OUT_COND" || record.Name == "MP_KANBAN_TRANS") && *record.Value != "true" {
			t.Fatal(record)
		}
	}
}
