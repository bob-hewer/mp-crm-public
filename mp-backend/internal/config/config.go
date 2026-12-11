// Package config reads the settings used by the running application.
package config

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/joho/godotenv"
)

type Config struct {
	Postgres    PostgresConfig
	Redis       RedisConfig
	HTTPAddress string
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
	httpHost := value("HTTP_HOST", "127.0.0.1")
	for _, setting := range []struct{ key, value string }{
		{"DB_USER", pg.User}, {"DB_NAME", pg.Database},
		{"DB_PASSWORD", pg.Password}, {"REDIS_PASSWORD", redis.Password},
	} {
		if setting.value == "" {
			return Config{}, fmt.Errorf("%s is required", setting.key)
		}
	}
	for _, setting := range []struct{ key, value string }{
		{"DB_HOST", pg.Host}, {"REDIS_HOST", redis.Host}, {"HTTP_HOST", httpHost},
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
	httpPort, err := parsePort("HTTP_PORT", value("HTTP_PORT", "3300"))
	if err != nil {
		return Config{}, err
	}
	return Config{Postgres: pg, Redis: redis, HTTPAddress: net.JoinHostPort(httpHost, strconv.Itoa(httpPort))}, nil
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
