package storage

import (
	"context"
	"errors"
	"strings"

	"mpcrm/internal/core/records/identity"
	"mpcrm/internal/utils/jsonutil"
)

const RecordMarkerName = ".mpcrm.json"
const MaxRecordMarkerBytes = 256

// A marker identifies a directory across renames. Never put a title, role,
// customer data or provider-specific credentials into the marker.
func RecordMarker(recordID string) []byte {
	if !identity.Valid(recordID) {
		return nil
	}
	return []byte(`{"recordId":"` + recordID + `"}`)
}

func ParseRecordMarker(data []byte) (string, error) {
	if len(data) > MaxRecordMarkerBytes {
		return "", ErrInvalid
	}
	v, err := jsonutil.ParseValue(data)
	obj, ok := v.(map[string]any)
	if err != nil || !ok || len(obj) != 1 {
		return "", ErrInvalid
	}
	id, ok := obj["recordId"].(string)
	if !ok || !identity.Valid(id) {
		return "", ErrInvalid
	}
	return id, nil
}

func validPathComponent(part string) bool {
	return ValidFolderName(part) && strings.TrimSpace(part) == part && !strings.HasSuffix(part, ".") && !strings.ContainsAny(part, `<>:"|?*`)
}

func ValidRecordFolder(folder string) bool {
	parts := strings.Split(folder, "/")
	return len(parts) == 3 && parts[0] == Files && validPathComponent(parts[1]) && validPathComponent(parts[2])
}

type recordMarkerDriver interface {
	EnsureRecordFolder(context.Context, Config, string, string) error
	RemoveRecordMarker(context.Context, Config, string, string) error
	FindMarkedFolder(context.Context, Config, string, string, string) (string, error)
}

func (a *Adapters) EnsureRecordFolder(ctx context.Context, c Config, folder, id string) error {
	d, ok := a.byType[c.Type].(recordMarkerDriver)
	if !ok {
		return ErrUnavailable
	}
	return d.EnsureRecordFolder(ctx, c, folder, id)
}

func (a *Adapters) RemoveRecordMarker(ctx context.Context, c Config, folder, id string) error {
	d, ok := a.byType[c.Type].(recordMarkerDriver)
	if !ok {
		return ErrUnavailable
	}
	return d.RemoveRecordMarker(ctx, c, folder, id)
}

func (a *Adapters) FindMarkedFolder(ctx context.Context, c Config, parent, id, expected string) (string, error) {
	d, ok := a.byType[c.Type].(recordMarkerDriver)
	if !ok {
		return "", ErrUnavailable
	}
	return d.FindMarkedFolder(ctx, c, parent, id, expected)
}

// FolderConflict identifies a newly selected destination that already
// holds someone else's directory. No provider path is exposed to clients.
type FolderConflict struct{ Connection string }

func (e *FolderConflict) Error() string { return "record directory is occupied" }
func (e *FolderConflict) Unwrap() error { return ErrConflict }

// Prepare the directory on all original destinations before publishing any
// data under it. A provider conflict must never replace a different marker.
func (s *Service) EnsureRecordFolder(ctx context.Context, f File, folder, recordID string) error {
	d, ok := s.driver.(recordMarkerDriver)
	if !ok || !ValidRecordFolder(folder) || !identity.Valid(recordID) {
		return ErrInvalid
	}
	for _, target := range []string{f.PrimaryID, f.ReplicaID} {
		if target == "" {
			continue
		}
		c, err := s.repo.GetConnection(ctx, target)
		if err != nil {
			return err
		}
		if err = d.EnsureRecordFolder(ctx, c.Config, folder, recordID); errors.Is(err, ErrConflict) {
			return &FolderConflict{Connection: target}
		} else if err != nil {
			return err
		}
	}
	return nil
}

// RemoveRecordMarker retires a reservation after the last live or pending
// upload leaves it. A foreign marker or a retired connection is left alone.
func (s *Service) RemoveRecordMarker(ctx context.Context, target, folder, recordID string) error {
	d, ok := s.driver.(recordMarkerDriver)
	if !ok || !ValidRecordFolder(folder) || !identity.Valid(recordID) {
		return ErrInvalid
	}
	c, err := s.repo.GetConnection(ctx, target)
	if errors.Is(err, ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	err = d.RemoveRecordMarker(ctx, c.Config, folder, recordID)
	if errors.Is(err, ErrConflict) || errors.Is(err, ErrNotFound) {
		return nil
	}
	return err
}

func (s *Service) ensureRepairFolder(ctx context.Context, f File, target string) error {
	if f.FolderID == "" {
		return nil
	}
	parts := strings.SplitN(f.BlobKey, "/", 4)
	if len(parts) != 4 {
		return ErrInvalid
	}
	f.PrimaryID, f.ReplicaID = target, ""
	return s.EnsureRecordFolder(ctx, f, strings.Join(parts[:3], "/"), f.FolderID)
}
