package config

import (
	"os"
	"strings"
	"testing"
)

const credentials = "DB_USER=app\nDB_PASSWORD='file value!$'\nDB_NAME=crm\nREDIS_PASSWORD=cache\n"

func cleanEnvironment(t *testing.T) {
	t.Helper()
	for _, key := range strings.Fields("DB_HOST DB_PORT DB_USER DB_PASSWORD DB_NAME POSTGRES_PORT REDIS_HOST REDIS_PORT REDIS_PASSWORD HTTP_HOST HTTP_PORT MPCRM_ENV_FILE") {
		t.Setenv(key, "")
		if err := os.Unsetenv(key); err != nil {
			t.Fatal(err)
		}
	}
	t.Chdir(t.TempDir())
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
		cfg.Redis != (RedisConfig{Host: "redis", Port: 6379, Password: "cache"}) || cfg.HTTPAddress != "127.0.0.1:3300" {
		t.Fatal("file values or network defaults were lost")
	}

	for k, v := range map[string]string{
		"DB_HOST": "p.example", "DB_PORT": "5543", "DB_USER": "other", "DB_NAME": "override", "DB_PASSWORD": " process$ ",
		"REDIS_HOST": "2001:db8::1", "REDIS_PORT": "6378", "REDIS_PASSWORD": "process",
		"HTTP_HOST": "::1", "HTTP_PORT": "4000",
	} {
		t.Setenv(k, v)
	}
	cfg, err = Load("")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Postgres != (PostgresConfig{Host: "p.example", Port: 5543, Database: "override", User: "other", Password: " process$ "}) ||
		cfg.Redis != (RedisConfig{Host: "2001:db8::1", Port: 6378, Password: "process"}) || cfg.HTTPAddress != "[::1]:4000" {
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
		{"DB_HOST", ""}, {"REDIS_HOST", "redis:9090"}, {"HTTP_HOST", "http://localhost"},
		{"DB_PORT", "0"}, {"DB_PORT", "-1"}, {"REDIS_PORT", "65536"}, {"HTTP_PORT", ""},
		{"HTTP_PORT", "sensitive-value-must-be-redacted"},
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
