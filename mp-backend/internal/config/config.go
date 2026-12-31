// Package config reads the settings used by the running application.
package config

import (
	"errors"
	"fmt"
	"math"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/joho/godotenv"
	"mpcrm/internal/core/expressions/formula"
	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/iam"
)

type Config struct {
	ExpressionMaxHops        int
	Kanban                   records.KanbanCapabilities
	environment              []Variable
	oauth                    map[string]oauthClient
	LoginLimits              iam.LoginLimits
	StorageDir               string
	MaxUploadBytes           int64
	MetadataDir              string
	SessionTTL               time.Duration
	SessionIdleTimeout       time.Duration
	SessionSlidingExpiration bool
	Postgres                 PostgresConfig
	Redis                    RedisConfig
	HTTPEnabled              bool
	HTTPAddress              string
	HTTPTrustedOrigin        string
	HTTPTrustedProxy         string
	WorkflowHTTPOrigins      integrations.WorkflowOrigins
}

const (
	defaultPostgresPort = "5432"
	defaultRedisPort    = "6379"
	maxUploadMiB        = fieldtypes.MaxSafeInteger >> 20
	maxSessionMinutes   = uint64(math.MaxInt64 / int64(time.Minute))
)

type PostgresConfig struct {
	Host     string
	Port     int
	User     string
	Password string
	Database string
}

type RedisConfig struct {
	Host     string
	Port     int
	Password string
}

// Load reads an explicit file, MPCRM_ENV_FILE, or an optional checkout-root .env,
// in that order. Process variables override file values, even when set to "".
func Load(path string) (Config, error) {
	file, err := readEnvFile(path)
	if err != nil {
		return Config{}, err
	}
	return validate(path, startup{file: file})
}

func validate(path string, loaded startup) (Config, error) {
	var err error
	// Collect independent settings before publication. A partially parsed
	// configuration never reaches the caller or triggers a restart.
	var invalid []error

	pg := PostgresConfig{
		Host: loaded.public("DB_HOST", "db"), User: loaded.public("DB_USER", ""),
		Database: loaded.public("DB_NAME", ""), Password: loaded.secret("DB_PASSWORD"),
	}
	redis := RedisConfig{Host: loaded.public("REDIS_HOST", "redis"), Password: loaded.secret("REDIS_PASSWORD")}
	for _, setting := range []struct{ key, value string }{
		{"DB_USER", pg.User}, {"DB_NAME", pg.Database},
		{"DB_PASSWORD", pg.Password}, {"REDIS_PASSWORD", redis.Password},
	} {
		if setting.value == "" {
			invalid = append(invalid, &InvalidSetting{Name: setting.key, Code: "required"})
		}
	}
	for _, setting := range []struct{ key, value string }{
		{"DB_HOST", pg.Host}, {"REDIS_HOST", redis.Host},
	} {
		if !validHost(setting.value) {
			invalid = append(invalid, &InvalidSetting{Name: setting.key, Code: "invalid_host"})
		}
	}
	if pg.Port, err = parsePort("DB_PORT", loaded.public("DB_PORT", defaultPostgresPort)); err != nil {
		invalid = append(invalid, err)
	}
	if redis.Port, err = parsePort("REDIS_PORT", loaded.public("REDIS_PORT", defaultRedisPort)); err != nil {
		invalid = append(invalid, err)
	}
	defaultMetadata, discoveryErr := defaultMetadataDir()
	cfg := Config{Postgres: pg, Redis: redis, MetadataDir: loaded.public("METADATA_DIR", defaultMetadata)}
	if cfg.LoginLimits, err = loadLoginLimits(loaded.public); err != nil {
		invalid = append(invalid, err)
	}
	if cfg.MetadataDir == "" && discoveryErr != nil {
		return Config{}, discoveryErr
	}
	cfg.StorageDir = loaded.public("STORAGE_DIR", "")
	if cfg.StorageDir != "" && !filepath.IsAbs(cfg.StorageDir) {
		return Config{}, errors.New("STORAGE_DIR must be an absolute directory")
	}
	// Receipts expose size as an exact JSON integer. Check the bound before
	// converting MiB to bytes so the shift cannot overflow.
	uploadMiB, err := strconv.ParseUint(loaded.public("MAX_UPLOAD_SIZE_MIB", strconv.FormatInt(storage.DefaultUploadLimit>>20, 10)), 10, 64)
	if err != nil || uploadMiB == 0 || uploadMiB > uint64(maxUploadMiB) {
		invalid = append(invalid, &InvalidSetting{Name: "MAX_UPLOAD_SIZE_MIB", Code: "invalid_upload_limit"})
	} else {
		cfg.MaxUploadBytes = int64(uploadMiB) << 20
	}
	hops, err := strconv.ParseUint(loaded.public("MP_EXPRESSION_MAX_HOPS", strconv.Itoa(formula.DefaultMaxHops)), 10, 31)
	if err != nil {
		invalid = append(invalid, &InvalidSetting{Name: "MP_EXPRESSION_MAX_HOPS", Code: "invalid_expression_hops"})
	}
	cfg.ExpressionMaxHops = int(hops)
	cfg.SessionTTL, err = parseMinutes("SESSION_TTL_MINUTES", loaded.public("SESSION_TTL_MINUTES", "1440"), 1)
	if err != nil {
		invalid = append(invalid, err)
	}
	cfg.SessionIdleTimeout, err = parseMinutes("SESSION_IDLE_MINUTES", loaded.public("SESSION_IDLE_MINUTES", "60"), 0)
	if err != nil {
		invalid = append(invalid, err)
	}
	switch loaded.public("SESSION_SLIDING_EXPIRATION", "true") {
	case "true":
		cfg.SessionSlidingExpiration = true
	case "false":
		cfg.SessionSlidingExpiration = false
	default:
		invalid = append(invalid, &InvalidSetting{Name: "SESSION_SLIDING_EXPIRATION", Code: "invalid_session_sliding"})
	}
	cfg.Kanban = records.DefaultKanban()
	for _, setting := range []struct {
		name    string
		enabled *bool
	}{
		{"MP_KANBAN_IN_REQUIRED", &cfg.Kanban.EntryRequired},
		{"MP_KANBAN_OUT_REQUIRED", &cfg.Kanban.ExitRequired},
		{"MP_KANBAN_IN_COND", &cfg.Kanban.EntryConditions},
		{"MP_KANBAN_OUT_COND", &cfg.Kanban.ExitConditions},
		{"MP_KANBAN_IN_AUTO", &cfg.Kanban.EntryAutomations},
		{"MP_KANBAN_OUT_AUTO", &cfg.Kanban.ExitAutomations},
		{"MP_KANBAN_TRANS", &cfg.Kanban.Transitions},
	} {
		switch loaded.public(setting.name, strconv.FormatBool(*setting.enabled)) {
		case "true":
			*setting.enabled = true
		case "false":
			*setting.enabled = false
		default:
			invalid = append(invalid, &InvalidSetting{Name: setting.name, Code: "invalid_boolean"})
		}
	}
	cfg.WorkflowHTTPOrigins, err = integrations.ParseWorkflowOrigins(loaded.public("WORKFLOW_HTTP_ORIGINS", ""))
	if err != nil {
		invalid = append(invalid, &InvalidSetting{Name: "WORKFLOW_HTTP_ORIGINS", Code: "invalid_workflow_origins"})
	}
	cfg.HTTPEnabled, err = strconv.ParseBool(loaded.public("HTTP_ENABLED", "false"))
	if err != nil {
		return Config{}, errors.New("HTTP_ENABLED must be a boolean")
	}
	// Keep the inputs for the default browser origin visible even when
	// an explicit trusted origin takes precedence.
	host := loaded.public("HTTP_HOST", "127.0.0.1")
	proxy := loaded.public("HTTP_TRUSTED_PROXY", "")
	publicHost := loaded.public("MP_CRM_HOST", "localhost")
	port := loaded.public("HTTP_PORT", "3200")
	defaultOrigin, originErr := defaultTrustedOrigin(publicHost, port)
	rawOrigin := loaded.public("HTTP_TRUSTED_ORIGIN", defaultOrigin)
	if cfg.HTTPEnabled {
		if proxy != "" && !validOriginHost(proxy) {
			invalid = append(invalid, &InvalidSetting{Name: "HTTP_TRUSTED_PROXY", Code: "invalid_host"})
		}
		cfg.HTTPTrustedProxy = proxy
		if !validHost(host) {
			return Config{}, errors.New("HTTP_HOST must be a hostname or an IP address")
		}
		// The listener address is independent of the origin presented by the proxy.
		cfg.HTTPAddress = net.JoinHostPort(host, "3200")
		// An explicit origin takes precedence even when no default can be derived.
		cfg.HTTPTrustedOrigin = defaultOrigin
		if rawOrigin != defaultOrigin {
			cfg.HTTPTrustedOrigin, originErr = trustedOrigin(rawOrigin)
		}
		// A browser change must retain an address for the confirming login.
		// A native setup may still intentionally disable browser writes.
		originOverride, overridden := loaded.overrides["HTTP_TRUSTED_ORIGIN"]
		if loaded.frozen && (originErr != nil || !browserAddress(cfg.HTTPTrustedOrigin) || overridden && originOverride == "") {
			invalid = append(invalid, &InvalidSetting{Name: "HTTP_TRUSTED_ORIGIN", Code: "invalid_origin"})
		} else if originErr != nil {
			return Config{}, originErr
		}
	}
	cfg.oauth, err = loaded.oauthClients()
	if err != nil {
		invalid = append(invalid, err)
	}
	if len(invalid) > 0 {
		return Config{}, errors.Join(invalid...)
	}
	loaded.processPaths(path)
	cfg.environment = loaded.rows
	return cfg, nil
}

func defaultMetadataDir() (string, error) {
	const mounted = "/data/mpcrm"
	if _, err := os.Stat(mounted); err == nil {
		return filepath.Join(mounted, "custom", "metadata"), nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	checkout, err := checkoutEnvFile()
	if err != nil || checkout == "" {
		return "", err
	}
	return filepath.Join(filepath.Dir(checkout), "mpcrm-data", "custom", "metadata"), nil
}

// Browsers treat numeric final labels as IPv4, including shortened, octal
// and hexadecimal forms. Only accept literals that keep the checked origin
// when the administrator follows the link and the browser sends Origin.
var numericHostSuffix = regexp.MustCompile(`(?i)(^|\.)([0-9]+|0x[0-9a-f]*)\.?$`)

func browserAddress(origin string) bool {
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" {
		return false
	}
	host := u.Hostname()
	if addr, err := netip.ParseAddr(host); err == nil {
		return !addr.Is4In6()
	}
	return !numericHostSuffix.MatchString(host)
}

func trustedOrigin(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil ||
		u.Path != "" || strings.ContainsAny(raw, "?#") || strings.HasSuffix(u.Host, ":") {
		return "", errors.New("HTTP_TRUSTED_ORIGIN must be an HTTP or HTTPS origin")
	}
	host := u.Hostname()
	if !validOriginHost(host) || strings.HasPrefix(u.Host, "[") != strings.Contains(host, ":") {
		return "", errors.New("HTTP_TRUSTED_ORIGIN must contain a valid hostname or IP address")
	}
	port := u.Port()
	if port != "" {
		n, err := parsePort("HTTP_TRUSTED_ORIGIN port", port)
		if err != nil {
			return "", err
		}
		port = strconv.Itoa(n)
	}
	return origin(u.Scheme, host, port), nil
}

func defaultTrustedOrigin(host, rawPort string) (string, error) {
	if !validOriginHost(host) {
		return "", errors.New("MP_CRM_HOST must be a hostname or an IP address")
	}
	if rawPort == "0" {
		// Port zero provides no browser origin. Require an explicit one for writes.
		return "", nil
	}
	port, err := parsePort("HTTP_PORT", rawPort)
	if err != nil {
		return "", err
	}
	return origin("http", host, strconv.Itoa(port)), nil
}

func validOriginHost(host string) bool {
	return validHost(host) && !strings.Contains(host, "%")
}

// Browsers omit default ports from Origin and enclose IPv6 literals in brackets.
func origin(scheme, host, port string) string {
	host = strings.ToLower(host)
	if addr, err := netip.ParseAddr(host); err == nil {
		host = addr.String()
	}
	if port == "" || scheme == "http" && port == "80" || scheme == "https" && port == "443" {
		if strings.Contains(host, ":") {
			host = "[" + host + "]"
		}
	} else {
		host = net.JoinHostPort(host, port)
	}
	return scheme + "://" + host
}

func readEnvFile(path string) (map[string]string, error) {
	optional := false
	if path == "" {
		if selected, ok := os.LookupEnv("MPCRM_ENV_FILE"); ok {
			if selected == "" {
				return nil, errors.New("MPCRM_ENV_FILE must be a file path")
			}
			path = selected
		} else {
			var err error
			path, err = checkoutEnvFile()
			if err != nil || path == "" {
				return nil, err
			}
			optional = true
		}
	}
	raw, err := os.ReadFile(path)
	if optional && errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read environment file: %w", err)
	}
	settings, err := godotenv.UnmarshalBytes(raw)
	if err != nil {
		// Parser errors can include the source line, including credentials.
		return nil, fmt.Errorf("invalid dotenv syntax in %q", path)
	}
	return settings, nil
}

// Restrict discovery to the checkout or its Go module. In particular, never
// load the .env of an arbitrary directory where an installed binary was run.
func checkoutEnvFile() (string, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return "", fmt.Errorf("locate checkout: %w", err)
	}
	roots := []string{cwd}
	if filepath.Base(cwd) == "mp-backend" {
		roots = append(roots, filepath.Dir(cwd))
	}
	for _, root := range roots {
		info, err := os.Stat(filepath.Join(root, "mp-backend", "go.mod"))
		switch {
		case errors.Is(err, os.ErrNotExist):
			continue
		case err != nil:
			return "", fmt.Errorf("locate checkout: %w", err)
		case info.Mode().IsRegular():
			return filepath.Join(root, ".env"), nil
		}
	}
	return "", nil
}

var hostLabel = regexp.MustCompile(`^[a-zA-Z0-9_](?:[a-zA-Z0-9_-]{0,61}[a-zA-Z0-9_])?$`)

func validHost(host string) bool {
	if _, err := netip.ParseAddr(host); err == nil {
		return true
	}
	host = strings.TrimSuffix(host, ".")
	if len(host) > 253 {
		return false
	}
	for label := range strings.SplitSeq(host, ".") {
		if !hostLabel.MatchString(label) {
			return false
		}
	}
	return true
}

func parsePort(name, value string) (int, error) {
	port, err := strconv.ParseUint(value, 10, 16)
	if err != nil || port == 0 {
		return 0, &InvalidSetting{Name: name, Code: "invalid_port"}
	}
	return int(port), nil
}

func parseMinutes(name, value string, minMinutes uint64) (time.Duration, error) {
	minutes, err := strconv.ParseUint(value, 10, 64)
	if err != nil || minutes < minMinutes || minutes > maxSessionMinutes {
		code := "invalid_session_ttl"
		if minMinutes == 0 {
			code = "invalid_session_idle"
		}
		return 0, &InvalidSetting{Name: name, Code: code}
	}
	return time.Duration(minutes) * time.Minute, nil
}
