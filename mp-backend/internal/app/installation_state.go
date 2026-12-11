package app

import (
	"errors"
	"os"
	"path/filepath"
)

func installationStateDir() (string, error) {
	root := os.Getenv("XDG_STATE_HOME")
	if !filepath.IsAbs(root) {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		root = filepath.Join(home, ".local", "state")
	}
	return filepath.Join(root, "mpcrm"), nil
}

// Publish and sync an installation marker without replacing an earlier one.
func createStateMarker(directory, name, value string) error {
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
	return syncMarkerDir(directory)
}

func syncMarkerDir(directory string) error {
	dir, err := os.Open(directory)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}
