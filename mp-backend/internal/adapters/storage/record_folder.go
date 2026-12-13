package storageadapter

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"strings"
	"time"
	"unicode/utf8"

	"mpcrm/internal/core/records/identity"
	"mpcrm/internal/core/storage"
)

const maxRecordFolderEntries = 10000

// A previous repair may already have recreated the expected directory.
// A duplicate of either name is ambiguous even if both names are identical.
type recordFolderSearch struct {
	suffix, expected, match string
	sawExpected             bool
}

func validRecordPart(name string) bool {
	return storage.ValidFolderName(name) && strings.TrimSpace(name) == name && !strings.HasSuffix(name, ".") && !strings.ContainsAny(name, "<>:\"|?*")
}

func (s *recordFolderSearch) consider(name string) error {
	if !strings.HasSuffix(name, s.suffix) || len(name) <= len(s.suffix) {
		return nil
	}
	if name == s.expected {
		if s.sawExpected {
			return storage.ErrConflict
		}
		s.sawExpected = true
	} else {
		if s.match != "" {
			return storage.ErrConflict
		}
		s.match = name
	}
	return nil
}

func findRecordFolder(ctx context.Context, valid error, parent, recordID, expected string, list func(context.Context, *recordFolderSearch) error) (string, error) {
	object, ok := strings.CutPrefix(parent, storage.Files+"/")
	suffix := " - " + recordID
	if valid != nil || !ok || !validRecordPart(object) || !identity.Valid(recordID) || !validRecordPart(expected) || !strings.HasSuffix(expected, suffix) || len(expected) <= len(suffix) {
		return "", storage.ErrInvalid
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return "", err
	}
	search := recordFolderSearch{suffix: suffix, expected: expected}
	err := list(ctx, &search)
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if err != nil {
		return "", err
	}
	if search.match == "" {
		return "", storage.ErrNotFound
	}
	if !validRecordPart(search.match) {
		return "", storage.ErrUnavailable
	}
	return search.match, nil
}

func (d Local) FindRecordFolder(ctx context.Context, c storage.Config, parent, recordID, expected string) (string, error) {
	return findRecordFolder(ctx, d.Validate(c), parent, recordID, expected, func(ctx context.Context, search *recordFolderSearch) error {
		return d.listRecordFolders(ctx, c, parent, search.consider)
	})
}

func (d Local) listRecordFolders(ctx context.Context, c storage.Config, parent string, visit func(string) error) error {
	root, err := d.directory(c.Root, parent, false, false)
	if errors.Is(err, os.ErrNotExist) {
		if err := d.Probe(ctx, c); err != nil {
			return err
		}
		return storage.ErrNotFound
	}
	if err != nil {
		return storage.ErrUnavailable
	}
	defer root.Close()
	dir, err := root.Open(".")
	if err != nil {
		return storage.ErrUnavailable
	}
	defer dir.Close()
	for seen := 0; ctx.Err() == nil; {
		entries, err := dir.ReadDir(128)
		seen += len(entries)
		if seen > maxRecordFolderEntries {
			return storage.ErrUnavailable
		}
		for _, entry := range entries {
			if entry.IsDir() {
				if err := visit(entry.Name()); err != nil {
					return err
				}
			}
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return storage.ErrUnavailable
		}
	}
	return ctx.Err()
}

func (d WebDAV) FindRecordFolder(ctx context.Context, c storage.Config, parent, recordID, expected string) (string, error) {
	return findRemoteRecordFolder(ctx, d, c, parent, recordID, expected)
}

func (d S3) FindRecordFolder(ctx context.Context, c storage.Config, parent, recordID, expected string) (string, error) {
	return findRemoteRecordFolder(ctx, d, c, parent, recordID, expected)
}

func (d *GoogleDrive) FindRecordFolder(ctx context.Context, c storage.Config, parent, recordID, expected string) (string, error) {
	return findRemoteRecordFolder(ctx, d, c, parent, recordID, expected)
}

func findRemoteRecordFolder(ctx context.Context, d rcloneProvider, c storage.Config, parent, recordID, expected string) (string, error) {
	return findRecordFolder(ctx, d.Validate(c), parent, recordID, expected, func(ctx context.Context, search *recordFolderSearch) error {
		r, err := d.remote(ctx, c)
		if err != nil {
			return storage.ErrUnavailable
		}
		return r.listRecordFolders(ctx, parent, search.consider)
	})
}

type remoteEntry struct {
	Name, Path string
	IsDir      *bool
	Size       *int64
}

func (r remote) listRecordFolders(ctx context.Context, parent string, visit func(string) error) error {
	return r.listEntries(ctx, parent, true, func(entry remoteEntry) error { return visit(entry.Name) })
}

func (r remote) listEntries(ctx context.Context, folder string, dirsOnly bool, visit func(remoteEntry) error) error {
	args := []string{"lsjson", "--max-depth", "1", "--no-modtime", "--no-mimetype"}
	if dirsOnly {
		args = append(args, "--dirs-only")
	}
	cmd := command(ctx, r.options, append(args, "--", r.path(folder))...)
	var buf bytes.Buffer
	cmd.Stdout = &limitedWriter{ctx: ctx, dst: &buf, remaining: 16 << 20}
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		var exit *exec.ExitError
		if errors.As(err, &exit) && (exit.ExitCode() == 3 || exit.ExitCode() == 4) {
			return storage.ErrNotFound
		}
		return storage.ErrUnavailable
	}
	return readRemoteEntries(buf.Bytes(), dirsOnly, visit)
}

func readRemoteEntries(data []byte, dirsOnly bool, visit func(remoteEntry) error) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	if first, err := dec.Token(); err != nil || first != json.Delim('[') || !utf8.Valid(data) {
		return storage.ErrUnavailable
	}
	for seen := 0; dec.More(); seen++ {
		var entry remoteEntry
		// Cap recovery fan-out, which can read a marker per child. A
		// direct name check examines just one size-limited listing.
		if dirsOnly && seen >= maxRecordFolderEntries || dec.Decode(&entry) != nil || entry.IsDir == nil || dirsOnly && !*entry.IsDir ||
			entry.Name == "" || entry.Path != entry.Name || strings.Contains(entry.Path, "/") {
			return storage.ErrUnavailable
		}
		if err := visit(entry); err != nil {
			return err
		}
	}
	if last, err := dec.Token(); err != nil || last != json.Delim(']') {
		return storage.ErrUnavailable
	}
	if _, err := dec.Token(); err != io.EOF {
		return storage.ErrUnavailable
	}
	return nil
}
