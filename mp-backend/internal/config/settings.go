package config

import (
	"crypto/rand"
	"errors"
	"maps"
	"sync"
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
}

type Change struct {
	Name  string
	Value *string
	Reset bool
}

var ErrInvalidChange = errors.New("invalid installation settings change")
var ErrSettingsConflict = errors.New("installation settings changed")

type InvalidSetting struct{ Name string }

func (e *InvalidSetting) Error() string {
	return e.Name + " must contain 1 to 1024 printable ASCII characters without spaces"
}

func editable(name string) bool {
	for _, provider := range oauthProviders {
		if name == provider.id || name == provider.secret {
			return true
		}
	}
	return false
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
		revision: saved.Revision, persisted: saved.Revision,
	}
	for name, in := range saved.Inputs {
		// The accepted version records the complete working set. Only explicit
		// replacements take precedence over the next launch's own sources.
		if in.Source == "override" {
			if !editable(name) {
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

func (s *Settings) Save(revision string, changes []Change) (string, []Variable, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if revision == "" || len(changes) == 0 {
		return "", nil, ErrInvalidChange
	}
	if revision != s.revision {
		return "", nil, ErrSettingsConflict
	}
	seen := make(map[string]bool)
	overrides := maps.Clone(s.overrides)
	for _, change := range changes {
		if !editable(change.Name) || seen[change.Name] || change.Reset == (change.Value != nil) {
			return "", nil, ErrInvalidChange
		}
		seen[change.Name] = true
		if change.Reset {
			delete(overrides, change.Name)
		} else {
			overrides[change.Name] = *change.Value
		}
	}
	next, err := validate(s.path, startup{original: s.original, frozen: true, overrides: overrides})
	if err != nil {
		return "", nil, err
	}
	saved := accepted{Revision: rand.Text(), Inputs: s.workingSet(overrides)}
	if err := writeAccepted(s.dir, s.persisted, saved); err != nil {
		return "", nil, err
	}
	s.persisted = saved.Revision
	s.current, s.overrides, s.revision = next, overrides, saved.Revision
	return s.revision, next.Environment(s.dir), nil
}
