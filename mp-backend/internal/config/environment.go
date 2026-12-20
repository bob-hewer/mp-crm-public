package config

import (
	"cmp"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

// Variable is safe to send to the installation administrator. A secret has
// only a presence flag, never a current, default or proposed string.
type Variable struct {
	Name       string  `json:"name"`
	Source     string  `json:"source"`
	Apply      string  `json:"apply"`
	Unit       string  `json:"unit,omitempty"`
	Default    *string `json:"default,omitempty"`
	Value      *string `json:"value,omitempty"`
	Configured *bool   `json:"configured,omitempty"`
	Pending    *string `json:"pending"`
}

// Each consumer explicitly selects a public or a secret input. Never enumerate
// the process environment or keep the dotenv document in the serving router.
type startup struct {
	file map[string]string
	rows []Variable
}

func (s *startup) lookup(name, fallback string) (string, string) {
	if v, ok := os.LookupEnv(name); ok {
		return v, "process"
	}
	if v, ok := s.file[name]; ok {
		return v, "file"
	}
	return fallback, "default"
}

func (s *startup) public(name, fallback string) string {
	value, source := s.lookup(name, fallback)
	row := Variable{Name: name, Source: source, Value: &value, Default: &fallback, Apply: "restart"}
	switch name {
	case "COMPOSE_PROJECT_NAME", "COMPOSE_FILE", "MP_CRM_IMAGE_REPOSITORY", "MP_CRM_IMAGE_TAG", "POSTGRES_PORT", "REDIS_PUBLISH_PORT":
		row.Apply = "deployment"
	case "MP_CRM_HOST", "HTTP_PORT", "HTTP_TRUSTED_ORIGIN":
		row.Apply = "address"
	case "SESSION_TTL_MINUTES", "SESSION_IDLE_MINUTES":
		row.Unit = "minutes"
	case "MAX_UPLOAD_SIZE_MIB":
		row.Unit = "MiB"
	case "LOGIN_ACCOUNT_ATTEMPTS", "LOGIN_IP_INITIAL_ATTEMPTS", "LOGIN_IP_AFTER_HOUR_ATTEMPTS", "LOGIN_IP_AFTER_DAY_ATTEMPTS":
		row.Unit = "attempts"
	}
	switch name {
	case "HTTP_TRUSTED_ORIGIN", "METADATA_DIR", "STORAGE_DIR", "POSTGRES_PORT", "REDIS_PUBLISH_PORT":
		if value == "" {
			row.Source = "default"
			row.Value = row.Default
		}
	}
	s.rows = append(s.rows, row)
	return *row.Value
}

func (s *startup) secret(name string) string {
	value, source := s.lookup(name, "")
	configured := value != ""
	s.rows = append(s.rows, Variable{Name: name, Source: source, Configured: &configured, Apply: "restart"})
	return value
}

// Environment describes the running process, even if its inputs change later.
func (c Config) Environment(stateDir string) []Variable {
	rows := slices.Clone(c.environment)
	for i := range rows {
		r := &rows[i]
		if r.Configured != nil {
			continue
		}
		// Numeric consumers accept leading zeroes. Present the integer the
		// process uses while preserving the original text of names and paths.
		if r.Unit != "" || strings.HasSuffix(r.Name, "_PORT") {
			if number, err := strconv.ParseUint(*r.Value, 10, 64); err == nil {
				r.Value = new(strconv.FormatUint(number, 10))
			}
		}
		switch r.Name {
		case "HTTP_TRUSTED_ORIGIN":
			r.Value = new(c.HTTPTrustedOrigin)
		case "XDG_STATE_HOME":
			if !filepath.IsAbs(*r.Value) {
				r.Source = "default"
				r.Value = new(filepath.Dir(stateDir))
			}
		case "STORAGE_DIR":
			r.Default = new(filepath.Join(stateDir, "storage-data"))
			if r.Source == "default" {
				r.Value = r.Default
			}
		case "METADATA_DIR":
			if *r.Default == "" {
				r.Default = new(filepath.Join(stateDir, "custom", "metadata"))
			}
			if r.Source == "default" {
				r.Value = r.Default
			}
		case "HTTP_ENABLED":
			r.Value = new(strconv.FormatBool(c.HTTPEnabled))
		case "WORKFLOW_HTTP_ORIGINS":
			r.Value = new(strings.Join(c.WorkflowHTTPOrigins, ", "))
		}
	}
	slices.SortFunc(rows, func(a, b Variable) int { return cmp.Compare(a.Name, b.Name) })
	return rows
}

// Compose imports the installation file into the server process. These are
// the supported inputs to the shipped service manifests and source installer.
func (s *startup) deployment(path string, postgresPort, redisPort int) {
	s.public("COMPOSE_PROJECT_NAME", "")
	s.public("COMPOSE_FILE", "")
	s.public("MP_CRM_IMAGE_REPOSITORY", "")
	s.public("MP_CRM_IMAGE_TAG", "")
	s.public("POSTGRES_PORT", strconv.Itoa(postgresPort))
	s.public("REDIS_PUBLISH_PORT", strconv.Itoa(redisPort))

	// The config file selector, XDG directories and rclone CA paths are read
	// directly from the process. A native dotenv file cannot override them.
	process := startup{}
	if path != "" {
		s.rows = append(s.rows, Variable{Name: "MPCRM_ENV_FILE", Source: "argument", Value: &path, Default: new(string), Apply: "restart"})
	} else {
		process.public("MPCRM_ENV_FILE", "")
	}
	for _, key := range []string{"XDG_STATE_HOME", "XDG_RUNTIME_DIR", "SSL_CERT_FILE", "SSL_CERT_DIR"} {
		process.public(key, "")
	}
	s.rows = append(s.rows, process.rows...)
}
