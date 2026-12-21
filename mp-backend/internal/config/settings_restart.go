package config

import (
	"maps"
	"os"
	"path/filepath"
)

const trialFormat = settingsFormat + "/trial"

func (s *Settings) LastRestart() Restart {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.restart != nil {
		return *s.restart
	}
	return Restart{}
}

// Stage keeps the checked batch separate from the accepted version. The
// daemon lock and admin lock give exactly one caller the right to launch it.
// A fresh daemon only ever opens accepted, even after a crash mid-drain.
func (s *Settings) Stage(revision string, next *Settings) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.revision != revision {
		return ErrSettingsConflict
	}
	if s.persisted != revision {
		if err := s.writeAccepted(s.persisted, accepted{Revision: revision, Inputs: s.workingSet(s.overrides), Restart: s.restart}); err != nil {
			return err
		}
		s.persisted = revision
	}
	current, aead, err := readAccepted(s.dir)
	if err != nil {
		return err
	}
	if current.Revision != revision {
		return ErrSettingsConflict
	}
	trial := accepted{Revision: next.revision, Inputs: next.workingSet(next.overrides)}
	root := filepath.Join(s.dir, "settings")
	if err := replaceVersion(root, "trial", trialFormat, aead, trial); err != nil {
		return err
	}
	if err := s.syncDir(root); err != nil {
		return err
	}
	// The fallback outcome is committed before the old listener can stop.
	current.Restart = &Restart{Revision: next.revision, Failure: "interrupted"}
	if err := s.writeAccepted(revision, current); err != nil {
		return err
	}
	if next.current.HTTPTrustedOrigin != s.current.HTTPTrustedOrigin {
		s.restart = &Restart{Revision: next.revision, LoginOrigin: next.current.HTTPTrustedOrigin}
	}
	next.persisted = revision
	return nil
}

// VerifyTrial checks that the staged version still matches the checked inputs.
func (s *Settings) VerifyTrial() error {
	trial, _, err := readVersion(s.dir, "trial", trialFormat)
	if err != nil || trial.Revision != s.revision || !maps.Equal(trial.Inputs, s.workingSet(s.overrides)) {
		return ErrSettingsConflict
	}
	return nil
}

// Confirm runs after acquiring the listener and verifying login, before
// admitting ordinary requests or starting workers. Check again after any
// wait for administrator sign-in, before accepting the staged inputs.
func (s *Settings) Confirm() error {
	if err := s.VerifyTrial(); err != nil {
		return err
	}
	trial := accepted{Revision: s.revision, Inputs: s.workingSet(s.overrides), Restart: &Restart{Revision: s.revision}}
	if err := s.writeAccepted(s.persisted, trial); err != nil {
		return err
	}
	s.persisted, s.restart = trial.Revision, trial.Restart
	s.DiscardTrial()
	return nil
}

func (s *Settings) DiscardTrial() {
	// A stale encrypted trial can never be launched on startup.
	_ = os.Remove(filepath.Join(s.dir, "settings", "trial"))
}

// Reject reports the rollback only after the accepted version is durable.
func (s *Settings) Reject(id, failure string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	defer s.DiscardTrial()
	outcome := &Restart{Revision: id, Failure: failure}
	if err := s.writeAccepted(s.persisted, accepted{Revision: s.revision, Inputs: s.workingSet(s.overrides), Restart: outcome}); err != nil {
		return err
	}
	s.restart = outcome
	return nil
}
