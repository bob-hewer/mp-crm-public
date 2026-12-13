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
					if err := search.consider(entry.Name()); err != nil {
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
	})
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
		cmd := command(ctx, r.options, "lsjson", "--dirs-only", "--max-depth", "1", "--no-modtime", "--no-mimetype", "--", r.path(parent))
		var buf bytes.Buffer
		cmd.Stdout = &limitedWriter{ctx: ctx, dst: &buf, remaining: 16 << 20}
		if err := cmd.Run(); err != nil {
			var exit *exec.ExitError
			if errors.As(err, &exit) && (exit.ExitCode() == 3 || exit.ExitCode() == 4) {
				return storage.ErrNotFound
			}
			return storage.ErrUnavailable
		}
		return search.readRclone(buf.Bytes())
	})
}

func (s *recordFolderSearch) readRclone(data []byte) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	if first, err := dec.Token(); err != nil || first != json.Delim('[') || !utf8.Valid(data) {
		return storage.ErrUnavailable
	}
	for seen := 0; dec.More(); seen++ {
		var entry struct {
			Name, Path string
			IsDir      bool
		}
		if seen >= maxRecordFolderEntries || dec.Decode(&entry) != nil || !entry.IsDir || entry.Name == "" || entry.Path != entry.Name || strings.Contains(entry.Path, "/") {
			return storage.ErrUnavailable
		}
		if err := s.consider(entry.Name); err != nil {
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
