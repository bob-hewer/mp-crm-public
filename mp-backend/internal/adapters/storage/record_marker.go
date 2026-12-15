package storageadapter

import (
	"context"
	"errors"
	"fmt"
	"time"

	"mpcrm/internal/core/records/identity"
	"mpcrm/internal/core/storage"
)

var errMultipleMarkers = fmt.Errorf("%w: multiple record markers", storage.ErrConflict)

func checkMarkerArgs(valid error, folder, recordID string) error {
	if valid != nil || !storage.ValidRecordFolder(folder) || !identity.Valid(recordID) {
		return storage.ErrInvalid
	}
	return nil
}

// Complete the bounded list before opening any candidate. Path-based access
// cannot disambiguate duplicate directory names, even on Google Drive.
func findMarkedFolder(ctx context.Context, valid error, parent, recordID, expected string,
	list func(context.Context, func(string) error) error,
	read func(context.Context, string) (string, error),
) (string, error) {
	if !validRecordPart(expected) {
		return "", storage.ErrInvalid
	}
	if err := checkMarkerArgs(valid, parent+"/"+expected, recordID); err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return "", err
	}
	seen := make(map[string]bool)
	var candidates []string
	var count int
	err := list(ctx, func(name string) error {
		count++
		if count > maxRecordFolderEntries {
			return storage.ErrUnavailable
		}
		if !storage.ValidRecordFolder(parent + "/" + name) {
			return nil
		}
		if seen[name] {
			return storage.ErrConflict
		}
		seen[name] = true
		if name != expected {
			candidates = append(candidates, name)
		}
		return ctx.Err()
	})
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if err != nil {
		return "", err
	}
	var match string
	for _, name := range candidates {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		id, err := read(ctx, parent+"/"+name)
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		if errors.Is(err, errMultipleMarkers) {
			return "", storage.ErrConflict
		}
		// An unrelated unmarked or malformed sibling cannot establish
		// ownership. A provider failure could hide a second matching marker.
		if errors.Is(err, storage.ErrNotFound) || errors.Is(err, storage.ErrConflict) {
			continue
		}
		if err != nil {
			return "", err
		}
		if id == recordID {
			if match != "" {
				return "", storage.ErrConflict
			}
			match = name
		}
	}
	if match == "" {
		return "", storage.ErrNotFound
	}
	return match, nil
}
