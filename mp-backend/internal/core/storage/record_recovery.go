package storage

import (
	"context"
	"errors"
	"strings"
	"time"
)

// Only maintenance work may enumerate the immediate children of an object's
// directory. A provider with no listing support still allows replica repair.
type recordFolderFinder interface {
	FindRecordFolder(ctx context.Context, c Config, parent, recordID, expected string) (string, error)
}

func (a *Adapters) FindRecordFolder(ctx context.Context, c Config, parent, recordID, expected string) (string, error) {
	driver, ok := a.byType[c.Type].(recordFolderFinder)
	if !ok {
		return "", ErrUnavailable
	}
	return driver.FindRecordFolder(ctx, c, parent, recordID, expected)
}

// Use a renamed directory only as a source of verified bytes. Never delete
// files found by discovery or change the address recorded by the CRM.
func (s *Service) renamedRecordCopy(ctx context.Context, f File, target string) *stagedFile {
	if ctx.Err() != nil || !f.ValidBlobKey() {
		return nil
	}
	parts := strings.Split(f.BlobKey, "/")
	if len(parts) < 5 {
		return nil
	}
	recordID := f.FolderID
	var find func(context.Context, Config, string, string, string) (string, error)
	if recordID != "" {
		finder, ok := s.driver.(recordMarkerDriver)
		if !ok {
			return nil
		}
		find = finder.FindMarkedFolder
	} else {
		// Record directories created before markers carried the full ID.
		recordID = namedID(parts[2], false)
		finder, ok := s.driver.(recordFolderFinder)
		if !ok || recordID == "" {
			return nil
		}
		find = finder.FindRecordFolder
	}
	c, err := s.repo.GetConnection(ctx, target)
	if err != nil {
		return nil
	}
	lookup, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	folder, err := find(lookup, c.Config, strings.Join(parts[:2], "/"), recordID, parts[2])
	if errors.Is(err, ErrConflict) {
		s.log.Printf("file storage: ambiguous record folder (record=%s connection=%s)", recordID, target)
	}
	if err != nil || folder == parts[2] || !ValidFolderName(folder) || f.FolderID == "" && namedID(folder, false) != recordID {
		return nil
	}
	parts[2] = folder
	f.BlobKey = strings.Join(parts, "/")
	body, _, err := s.verifiedCopy(ctx, f, target)
	if err != nil {
		return nil
	}
	return body
}
