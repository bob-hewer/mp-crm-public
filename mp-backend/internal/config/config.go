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
	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/iam"
)

type Config struct {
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
	value := func(key, fallback string) string {
		if v, ok := os.LookupEnv(key); ok {
			return v
		}
		if v, ok := file[key]; ok {
			return v
		}
		return fallback
	}

	pg := PostgresConfig{
		Host: value("DB_HOST", "db"), User: value("DB_USER", ""),
		Database: value("DB_NAME", ""), Password: value("DB_PASSWORD", ""),
	}
	redis := RedisConfig{Host: value("REDIS_HOST", "redis"), Password: value("REDIS_PASSWORD", "")}
	for _, setting := range []struct{ key, value string }{
		{"DB_USER", pg.User}, {"DB_NAME", pg.Database},
		{"DB_PASSWORD", pg.Password}, {"REDIS_PASSWORD", redis.Password},
	} {
		if setting.value == "" {
			return Config{}, fmt.Errorf("%s is required", setting.key)
		}
	}
	for _, setting := range []struct{ key, value string }{
		{"DB_HOST", pg.Host}, {"REDIS_HOST", redis.Host},
	} {
		if !validHost(setting.value) {
			return Config{}, fmt.Errorf("%s must be a hostname or an IP address", setting.key)
		}
	}
	if pg.Port, err = parsePort("DB_PORT", value("DB_PORT", "5432")); err != nil {
		return Config{}, err
	}
	if redis.Port, err = parsePort("REDIS_PORT", value("REDIS_PORT", "6379")); err != nil {
		return Config{}, err
	}
	cfg := Config{Postgres: pg, Redis: redis, MetadataDir: value("METADATA_DIR", "")}
	if cfg.LoginLimits, err = loadLoginLimits(value); err != nil {
		return Config{}, err
	}
	if cfg.MetadataDir == "" {
		const mounted = "/data/mpcrm"
		if _, e := os.Stat(mounted); e == nil {
			cfg.MetadataDir = filepath.Join(mounted, "custom", "metadata")
		} else if !errors.Is(e, os.ErrNotExist) {
			return Config{}, e
		} else if checkout, e := checkoutEnvFile(); e != nil {
			return Config{}, e
		} else if checkout != "" {
			cfg.MetadataDir = filepath.Join(filepath.Dir(checkout), "mpcrm-data", "custom", "metadata")
		}
	}
	cfg.StorageDir = value("STORAGE_DIR", "")
	if cfg.StorageDir != "" && !filepath.IsAbs(cfg.StorageDir) {
		return Config{}, errors.New("STORAGE_DIR must be an absolute directory")
	}
	// Receipts expose size as an exact JSON integer. Check the bound before
	// converting MiB to bytes so the shift cannot overflow.
	uploadMiB, err := strconv.ParseUint(value("MAX_UPLOAD_SIZE_MIB", strconv.FormatInt(storage.DefaultUploadLimit>>20, 10)), 10, 64)
	if err != nil || uploadMiB == 0 || uploadMiB > uint64(fieldtypes.MaxSafeInteger>>20) {
		return Config{}, fmt.Errorf("MAX_UPLOAD_SIZE_MIB must be a whole number between 1 and %d", fieldtypes.MaxSafeInteger>>20)
	}
	cfg.MaxUploadBytes = int64(uploadMiB) << 20
	cfg.SessionTTL, err = parseMinutes("SESSION_TTL_MINUTES", value("SESSION_TTL_MINUTES", "1440"), 1)
	if err != nil {
		return Config{}, err
	}
	cfg.SessionIdleTimeout, err = parseMinutes("SESSION_IDLE_MINUTES", value("SESSION_IDLE_MINUTES", "60"), 0)
	if err != nil {
		return Config{}, err
	}
	switch value("SESSION_SLIDING_EXPIRATION", "true") {
	case "true":
		cfg.SessionSlidingExpiration = true
	case "false":
		cfg.SessionSlidingExpiration = false
	default:
		return Config{}, errors.New("SESSION_SLIDING_EXPIRATION must be true or false")
	}
	cfg.WorkflowHTTPOrigins, err = integrations.ParseWorkflowOrigins(value("WORKFLOW_HTTP_ORIGINS", ""))
	if err != nil {
		return Config{}, err
	}
	cfg.HTTPEnabled, err = strconv.ParseBool(value("HTTP_ENABLED", "false"))
	if err != nil {
		return Config{}, errors.New("HTTP_ENABLED must be a boolean")
	}
	if !cfg.HTTPEnabled {
		return cfg, nil
	}
	cfg.HTTPTrustedProxy = value("HTTP_TRUSTED_PROXY", "")
	if cfg.HTTPTrustedProxy != "" && !validOriginHost(cfg.HTTPTrustedProxy) {
		return Config{}, errors.New("HTTP_TRUSTED_PROXY must be one proxy hostname or IP address")
	}
	host := value("HTTP_HOST", "127.0.0.1")
	if !validHost(host) {
		return Config{}, errors.New("HTTP_HOST must be a hostname or an IP address")
	}
	// The listener address is independent of the origin presented by the proxy.
	cfg.HTTPAddress = net.JoinHostPort(host, "3200")
	cfg.HTTPTrustedOrigin, err = trustedOrigin(value)
	if err != nil {
		return Config{}, err
	}
	return cfg, nil
}

func trustedOrigin(value func(string, string) string) (string, error) {
	if raw := value("HTTP_TRUSTED_ORIGIN", ""); raw != "" {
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
	host := value("MP_CRM_HOST", "localhost")
	if !validOriginHost(host) {
		return "", errors.New("MP_CRM_HOST must be a hostname or an IP address")
	}
	rawPort := value("HTTP_PORT", "3200")
	if rawPort == "0" {
		// Docker chooses the actual host port. No browser origin is trusted until
		// the operator supplies its exact public origin.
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
		return 0, fmt.Errorf("%s must be an integer between 1 and 65535", name)
	}
	return int(port), nil
}

func parseMinutes(name, value string, minMinutes uint64) (time.Duration, error) {
	const maxMinutes = uint64(math.MaxInt64 / int64(time.Minute))
	minutes, err := strconv.ParseUint(value, 10, 64)
	if err != nil || minutes < minMinutes || minutes > maxMinutes {
		return 0, fmt.Errorf("%s must be a whole number of minutes between %d and %d", name, minMinutes, maxMinutes)
	}
	return time.Duration(minutes) * time.Minute, nil
}
