package storage

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"

	"mpcrm/internal/utils/statefile"
)

// CredentialKey reads or creates the key that belongs to durable installation state, separately from
// the encrypted database. Publish it atomically even for concurrent starts.
func CredentialKey(dir string) ([]byte, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	name := filepath.Join(dir, "key")
	if _, err := os.Lstat(name); errors.Is(err, os.ErrNotExist) {
		var key [32]byte
		rand.Read(key[:])
		if err := statefile.CreateMarker(dir, "key", hex.EncodeToString(key[:])); err != nil {
			return nil, err
		}
	} else if err != nil {
		return nil, err
	}
	return ReadCredentialKey(dir)
}

// ReadCredentialKey never replaces a missing key during inspection or restart.
func ReadCredentialKey(dir string) ([]byte, error) {
	name := filepath.Join(dir, "key")
	st, err := os.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() || st.Mode().Perm()&0077 != 0 {
		return nil, errors.New("file storage key must be a private regular file")
	}
	f, err := os.Open(name)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, 66))
	if err != nil {
		return nil, err
	}
	key, err := hex.DecodeString(strings.TrimSuffix(string(raw), "\n"))
	if err != nil || len(key) != 32 {
		return nil, errors.New("invalid file storage key")
	}
	return key, nil
}
