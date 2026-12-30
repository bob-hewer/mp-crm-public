package config

import (
	"crypto/rand"
	"errors"
	"fmt"
	"maps"
	"slices"
	"sync"

	"mpcrm/internal/utils/statefile"
)

// Settings belongs to the instance holding the daemon lock. Only validated,
// durably published versions may replace the live configuration.
type Settings struct {
	mu        sync.RWMutex
	path, dir string
	original  map[string]input
	overrides map[string]string
	revision  string
	persisted string
	current   Config
	restart   *Restart
	syncDir   func(string) error
}

type Change struct {
	Name  string
	Value *string
	Reset bool
}

var ErrInvalidChange = errors.New("invalid installation settings change")
var ErrSettingsConflict = errors.New("installation settings changed")

type InvalidSetting struct{ Name, Code string }

func (e *InvalidSetting) Error() string {
	switch e.Code {
	case "required":
		return e.Name + " is required"
	case "invalid_host":
		return e.Name + " must be a hostname or an IP address"
	case "invalid_port":
		return e.Name + " must be an integer between 1 and 65535"
	case "invalid_expression_hops":
		return e.Name + " must be an integer from 0 to 2147483647"
	case "invalid_upload_limit":
		return fmt.Sprintf("%s must be a whole number between 1 and %d", e.Name, maxUploadMiB)
	case "invalid_session_ttl":
		return fmt.Sprintf("%s must be a whole number of minutes between 1 and %d", e.Name, maxSessionMinutes)
	case "invalid_session_idle":
		return fmt.Sprintf("%s must be a whole number of minutes between 0 and %d", e.Name, maxSessionMinutes)
	case "invalid_session_sliding", "invalid_boolean":
		return e.Name + " must be true or false"
	case "invalid_attempts":
		return e.Name + " must be an integer from 1 to 2147483647"
	case "invalid_workflow_origins":
		return e.Name + " requires comma-separated public HTTPS origins without a port, path or credentials"
	case "invalid_oauth_credential":
		return e.Name + " must contain 1 to 1024 printable ASCII characters without spaces"
	}
	return e.Name + ": " + e.Code
}

var restartInputs = []string{
	"MP_KANBAN_IN_REQUIRED", "MP_KANBAN_OUT_REQUIRED", "MP_KANBAN_IN_COND", "MP_KANBAN_OUT_COND", "MP_KANBAN_IN_AUTO", "MP_KANBAN_OUT_AUTO", "MP_KANBAN_TRANS",
	"WORKFLOW_HTTP_ORIGINS", "HTTP_TRUSTED_ORIGIN", "HTTP_TRUSTED_PROXY",
	"DB_HOST", "DB_PORT", "DB_NAME", "DB_USER", "DB_PASSWORD",
	"REDIS_HOST", "REDIS_PORT", "REDIS_PASSWORD",
	"MAX_UPLOAD_SIZE_MIB", "MP_EXPRESSION_MAX_HOPS", "SESSION_TTL_MINUTES", "SESSION_SLIDING_EXPIRATION",
	"LOGIN_ACCOUNT_ATTEMPTS", "LOGIN_IP_INITIAL_ATTEMPTS", "LOGIN_IP_AFTER_HOUR_ATTEMPTS", "LOGIN_IP_AFTER_DAY_ATTEMPTS",
}

// EditableSettings is the complete list accepted by the browser API.
func EditableSettings() []string {
	// The idle threshold is reserved. Updating the stored value does not
	// change any live session or require rebuilding the session manager.
	names := append(slices.Clone(restartInputs), "SESSION_IDLE_MINUTES")
	for _, provider := range oauthProviders {
		names = append(names, provider.id, provider.secret)
	}
	return names
}

func OpenSettings(path, stateDir string) (*Settings, error) {
	file, err := readEnvFile(path)
	if err != nil {
		return nil, err
	}
	saved, _, err := readAccepted(stateDir)
	if err != nil {
		return nil, err
	}
	s := &Settings{
		path: path, dir: stateDir, original: make(map[string]input), overrides: make(map[string]string),
		revision: saved.Revision, persisted: saved.Revision, restart: saved.Restart, syncDir: statefile.SyncDir,
	}
	editable := EditableSettings()
	for name, in := range saved.Inputs {
		// The accepted version records the complete working set. Only explicit
		// replacements take precedence over the next launch's own sources.
		if in.Source == "override" {
			if !slices.Contains(editable, name) {
				return nil, ErrInvalidChange
			}
			s.overrides[name] = in.Value
		}
	}
	s.current, err = validate(path, startup{file: file, original: s.original, overrides: s.overrides})
	if err != nil {
		return nil, err
	}
	if s.revision == "" || !maps.Equal(saved.Inputs, s.workingSet(s.overrides)) {
		s.revision = rand.Text()
	}
	return s, nil
}

func (s *Settings) workingSet(overrides map[string]string) map[string]input {
	active := maps.Clone(s.original)
	for name, value := range overrides {
		active[name] = input{value, "override"}
	}
	return active
}

func (s *Settings) Current() Config {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.current
}

// OAuth resolves a complete client pair at the time of use, including after
// a hot replacement. Never send the secret to a browser or a log.
func (s *Settings) OAuth(provider string) (clientID, clientSecret string, ready bool) {
	client := s.Current().oauth[provider]
	if client.id == "" || client.secret == "" {
		return "", "", false
	}
	return client.id, client.secret, true
}

func (s *Settings) Environment() (string, []Variable) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.revision, s.current.Environment(s.dir)
}

// Prepare parses a complete prospective configuration against the frozen
// startup inputs. The caller may inspect it without affecting current readers.
func (s *Settings) Prepare(revision string, changes []Change) (*Settings, bool, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if revision == "" || len(changes) == 0 {
		return nil, false, ErrInvalidChange
	}
	if revision != s.revision {
		return nil, false, ErrSettingsConflict
	}
	restart := false
	editable := EditableSettings()
	seen := make(map[string]bool)
	overrides := maps.Clone(s.overrides)
	for _, change := range changes {
		if !slices.Contains(editable, change.Name) || seen[change.Name] || change.Reset == (change.Value != nil) {
			return nil, false, ErrInvalidChange
		}
		seen[change.Name] = true
		restart = restart || slices.Contains(restartInputs, change.Name)
		if change.Reset {
			delete(overrides, change.Name)
		} else {
			overrides[change.Name] = *change.Value
		}
	}
	next, err := validate(s.path, startup{original: s.original, frozen: true, overrides: overrides})
	if err != nil {
		return nil, false, err
	}
	return &Settings{
		path: s.path, dir: s.dir, original: s.original, current: next, overrides: overrides,
		revision: rand.Text(), persisted: s.persisted, syncDir: s.syncDir,
	}, restart, nil
}

func (s *Settings) Save(revision string, changes []Change) (string, []Variable, error) {
	next, restart, err := s.Prepare(revision, changes)
	if err != nil {
		return "", nil, err
	}
	if restart {
		return "", nil, ErrInvalidChange
	}
	return s.Publish(revision, next)
}

func (s *Settings) Publish(revision string, next *Settings) (string, []Variable, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if revision != s.revision {
		return "", nil, ErrSettingsConflict
	}
	saved := accepted{Revision: next.revision, Inputs: next.workingSet(next.overrides)}
	if err := s.writeAccepted(s.persisted, saved); err != nil {
		return "", nil, err
	}
	s.persisted = saved.Revision
	s.restart = nil
	s.current, s.overrides, s.revision = next.current, next.overrides, saved.Revision
	return s.revision, s.current.Environment(s.dir), nil
}

// BundledDataServices reports whether a physical copy of the standard
// Compose services would cover the daemon's selected data sources. The
// host tool verifies the original ports and database against both containers.
func (s *Settings) BundledDataServices() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	port := func(name, fallback string) int {
		value := s.original[name]
		if value.Source == "" {
			value.Value = fallback
		}
		n, _ := parsePort(name, value.Value)
		return n
	}
	pg, cache := s.current.Postgres, s.current.Redis
	return pg.Host == "db" && pg.Port == port("DB_PORT", defaultPostgresPort) && pg.Database == s.original["DB_NAME"].Value &&
		cache.Host == "redis" && cache.Port == port("REDIS_PORT", defaultRedisPort)
}
