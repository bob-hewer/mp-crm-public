package config

import (
	"crypto/aes"
	"crypto/cipher"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"

	"mpcrm/internal/core/storage"
	"mpcrm/internal/utils/statefile"
)

type Restart struct {
	// Only the owner of the running trial can accept a new browser login.
	LoginOrigin string `json:"-"`
	Revision    string `json:"revision"`
	Failure     string `json:"failure,omitempty"`
}

type accepted struct {
	Restart  *Restart         `json:"restart,omitempty"`
	Revision string           `json:"revision"`
	Inputs   map[string]input `json:"inputs"`
}

const settingsFormat = "mpcrm/installation-settings/v1"

func settingsCipher(dir string, first bool) (cipher.AEAD, error) {
	load := storage.ReadCredentialKey
	if first {
		load = storage.CredentialKey
	}
	key, err := load(filepath.Join(dir, "settings-key"))
	if err != nil {
		return nil, errors.New("cannot load the private installation settings key")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCMWithRandomNonce(block)
}

func readAccepted(dir string) (accepted, cipher.AEAD, error) {
	return readVersion(dir, "accepted", settingsFormat)
}

func readVersion(dir, name, format string) (accepted, cipher.AEAD, error) {
	data, err := os.ReadFile(filepath.Join(dir, "settings", name))
	if errors.Is(err, os.ErrNotExist) {
		return accepted{}, nil, nil
	}
	if err != nil {
		return accepted{}, nil, err
	}
	aead, err := settingsCipher(dir, false)
	if err != nil {
		return accepted{}, nil, err
	}
	var saved accepted
	raw, err := aead.Open(nil, nil, data, []byte(format))
	if err != nil || json.Unmarshal(raw, &saved) != nil || saved.Revision == "" || saved.Inputs == nil {
		return accepted{}, nil, errors.New("cannot verify the installation settings and key")
	}
	return saved, aead, nil
}

func writeAccepted(dir, expected string, saved accepted) error {
	root := filepath.Join(dir, "settings")
	if err := os.MkdirAll(root, 0700); err != nil {
		return err
	}

	// Authenticate the previous version again before reusing the key. A lost
	// or replaced key must never make a save destroy the last working copy.
	current, aead, err := readAccepted(dir)
	if err != nil {
		return err
	}
	if current.Revision != expected {
		return ErrSettingsConflict
	}
	if aead == nil {
		aead, err = settingsCipher(dir, true)
		if err != nil {
			return err
		}
	}
	return writeVersion(root, "accepted", settingsFormat, aead, saved)
}

// Snapshot authenticates the durable version, then seals the current inputs
// without any restart journal. Only the operator's separate key can open it.
func (s *Settings) Snapshot() ([]byte, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	current, aead, err := readAccepted(s.dir)
	if err != nil {
		return nil, err
	}
	if current.Revision != s.persisted {
		return nil, ErrSettingsConflict
	}
	if aead == nil {
		return nil, nil
	}
	return sealVersion(settingsFormat, aead, accepted{Revision: s.revision, Inputs: s.workingSet(s.overrides)})
}

func sealVersion(format string, aead cipher.AEAD, saved accepted) ([]byte, error) {
	raw, err := json.Marshal(saved)
	if err != nil {
		return nil, err
	}
	return aead.Seal(nil, nil, raw, []byte(format)), nil
}

func writeVersion(root, name, format string, aead cipher.AEAD, saved accepted) error {
	path := filepath.Join(root, name)
	data, err := sealVersion(format, aead, saved)
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(root, "."+name+"-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(data); err == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	if err := os.Rename(f.Name(), path); err != nil {
		return err
	}
	return statefile.SyncDir(root)
}
