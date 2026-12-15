// Package statefile maintains durable local installation witnesses.
package statefile

import (
	"errors"
	"os"
	"path/filepath"
)

// CreateMarker publishes and syncs an installation marker without replacing an earlier one.
func CreateMarker(directory, name, value string) error {
	f, err := os.CreateTemp(directory, ".installation-marker-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.WriteString(value + "\n"); err == nil {
		err = f.Sync()
	}
	err = errors.Join(err, f.Close())
	if err != nil {
		return err
	}
	err = os.Link(f.Name(), filepath.Join(directory, name))
	if err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	return SyncDir(directory)
}

func SyncDir(directory string) error {
	dir, err := os.Open(directory)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}
