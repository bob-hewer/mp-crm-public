package storage

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"sync"
	"time"

	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/records/identity"
)

const (
	DefaultUploadLimit int64 = 200 << 20
	transferTimeout          = 5 * time.Minute
)

var (
	ErrTooLarge    = errors.New("file exceeds storage size limit")
	ErrUnavailable = errors.New("file storage unavailable")
	// ErrLocalStaging reports a failure writing the private download destination.
	ErrLocalStaging = fmt.Errorf("%w: local download staging failed", ErrUnavailable)
)

// Driver arguments are server-generated blob keys and private staging paths.
// The byte ceiling is the staged or recorded file size. Enforce it on reads
// even when the provider reports a smaller length. A new upload policy must
// never prevent verification or repair of previously accepted files.
// Get returns the hexadecimal SHA-256 of the bytes successfully staged.
// It reports local destination failures as ErrLocalStaging. Other transfer
// failures can make the source unavailable for verification or repair.
type Driver interface {
	Put(context.Context, Config, string, string, int64) error
	Get(context.Context, Config, string, string, int64) (string, error)
	Probe(context.Context, Config) error
}

type Service struct {
	uploadLimit int64
	repo        Repository
	driver      Driver
	log         *log.Logger
	now         func() time.Time
}

func NewService(repo Repository, driver Driver, logger *log.Logger) *Service {
	if logger == nil {
		logger = log.Default()
	}
	return &Service{repo: repo, driver: driver, log: logger, now: time.Now}
}

// WithUploadLimit configures new uploads in bytes. Zero keeps the default for
// applications that construct a Config without reading environment settings.
func (s Service) WithUploadLimit(limit int64) *Service {
	if limit < 0 || limit > fieldtypes.MaxSafeInteger {
		panic("invalid upload limit")
	}
	s.uploadLimit = limit
	return &s
}

func (s *Service) UploadLimit() int64 {
	if s.uploadLimit == 0 {
		return DefaultUploadLimit
	}
	return s.uploadLimit
}

// cancelReader checks cancellation between upload chunks.
type cancelReader struct {
	ctx context.Context
	r   io.Reader
}

func (r cancelReader) Read(b []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.r.Read(b)
}

type stagedFile struct{ *os.File }

func (f stagedFile) Close() error { return errors.Join(f.File.Close(), os.Remove(f.Name())) }

func stageUpload(ctx context.Context, src io.Reader, limit int64) (path, digest string, size int64, err error) {
	f, err := os.CreateTemp("", "mpcrm-upload-*")
	if err != nil {
		return "", "", 0, err
	}
	name := f.Name()
	defer func() {
		if err != nil {
			_ = os.Remove(name)
		}
	}()
	hash := sha256.New()
	size, err = io.Copy(io.MultiWriter(f, hash), io.LimitReader(cancelReader{ctx, src}, limit+1))
	err = errors.Join(err, f.Close())
	if err != nil {
		return "", "", 0, err
	}
	if size > limit {
		return "", "", 0, ErrTooLarge
	}
	return name, hex.EncodeToString(hash.Sum(nil)), size, nil
}

// Upload publishes a file ID only after one or more immutable copies and
// their locations (including pending repairs) have been recorded durably.
func (s *Service) Upload(ctx context.Context, purpose string, src io.Reader) (File, error) {
	return s.upload(ctx, purpose, src, false, nil)
}

// UploadPrepared records the owner and both intended destinations before
// the first remote write. The caller can recover a partial transfer even if
// the final database transaction fails or the process stops mid-upload.
func (s *Service) UploadPrepared(ctx context.Context, purpose string, src io.Reader, reserve func(context.Context, File) error) (File, error) {
	if reserve == nil {
		return File{}, ErrInvalid
	}
	return s.upload(ctx, purpose, src, false, func(ctx context.Context, f File, _ string) error {
		return reserve(ctx, f)
	})
}

// UploadPreparedAttachment stages a file for a previously validated restore
// target. The target record is created only in the final publication, so
// the caller must reserve an unready upload and finish it in that transaction.
func (s *Service) UploadPreparedAttachment(ctx context.Context, src io.Reader, reserve func(context.Context, File) error) (File, error) {
	if reserve == nil {
		return File{}, ErrInvalid
	}
	return s.upload(ctx, Files, src, true, func(ctx context.Context, f File, _ string) error {
		return reserve(ctx, f)
	})
}

// prepare may inspect the staged bytes and reserve destinations. The path
// is private to the service and valid only for the lifetime of this call.
func (s *Service) upload(ctx context.Context, purpose string, src io.Reader, attachment bool, prepare func(context.Context, File, string) error) (File, error) {
	return s.uploadAs(ctx, purpose, identity.New(), src, attachment, prepare)
}

// RestoreAttachment retains an immutable file identity shared by records,
// image variants and history. Reserve must atomically claim a previously
// unused ID before the first write. Paths and destinations remain local.
func (s *Service) RestoreAttachment(ctx context.Context, id string, src io.Reader, reserve func(context.Context, File) error) (File, error) {
	if !identity.Valid(id) || reserve == nil {
		return File{}, ErrInvalid
	}
	return s.uploadAs(ctx, Files, id, src, true, func(ctx context.Context, f File, _ string) error { return reserve(ctx, f) })
}

func (s *Service) uploadAs(ctx context.Context, purpose, id string, src io.Reader, attachment bool, prepare func(context.Context, File, string) error) (File, error) {
	if !ValidPurpose(purpose) || src == nil {
		return File{}, ErrInvalid
	}
	a, err := s.repo.GetAssignment(ctx, purpose)
	if err != nil {
		return File{}, err
	}
	path, digest, size, err := stageUpload(ctx, src, s.UploadLimit())
	if err != nil {
		return File{}, err
	}
	defer os.Remove(path)
	f := File{ID: id, Purpose: purpose, SHA256: digest, Size: size, PrimaryID: a.PrimaryID, ReplicaID: a.ReplicaID}
	if attachment {
		// A draft may never be saved, and a direct create may not yet
		// have an ID or a title. Publish a named path only after binding.
		f.BlobKey = "files/_staged/" + f.ID
	}
	if prepare != nil {
		if err := prepare(ctx, f, path); err != nil {
			return File{}, err
		}
	}
	key := blobKey(f)
	var writes sync.WaitGroup
	writes.Go(func() { f.PrimaryReady = s.put(ctx, a.PrimaryID, key, path, size) == nil })
	if a.ReplicaID != "" {
		writes.Go(func() { f.ReplicaReady = s.put(ctx, a.ReplicaID, key, path, size) == nil })
	}
	writes.Wait()
	if err = ctx.Err(); err != nil {
		return File{}, err
	}
	if !f.PrimaryReady && !f.ReplicaReady {
		s.log.Printf("file storage: upload failed for all assigned copies (purpose=%s)", purpose)
		return File{}, ErrUnavailable
	}
	first, err := s.repo.CommitFile(ctx, f)
	if err != nil {
		return File{}, err
	}
	if first {
		target := f.ReplicaID
		if !f.PrimaryReady {
			target = f.PrimaryID
		}
		s.logMissing(purpose, target)
	}
	return f, nil
}

func (s *Service) logMissing(purpose, id string) {
	s.log.Printf("file storage: copy unavailable, repair queued (purpose=%s connection=%s)", purpose, id)
}

func (s *Service) put(ctx context.Context, id, key, path string, size int64) error {
	ctx, cancel := context.WithTimeout(ctx, transferTimeout)
	defer cancel()
	c, err := s.repo.GetConnection(ctx, id)
	if err != nil {
		return err
	}
	return s.driver.Put(ctx, c.Config, key, path, size)
}

// verifiedCopy returns a private file positioned at byte zero. A bad copy is
// distinguished from a staging/database error so a local disk failure does not
// declare every remote destination unhealthy.
func (s *Service) verifiedCopy(ctx context.Context, f File, id string) (body *stagedFile, badCopy bool, err error) {
	ctx, cancel := context.WithTimeout(ctx, transferTimeout)
	defer cancel()
	c, err := s.repo.GetConnection(ctx, id)
	if err != nil {
		return nil, false, err
	}
	if !f.ValidBlobKey() || f.Size < 0 || f.Size > fieldtypes.MaxSafeInteger {
		return nil, false, ErrInvalid
	}
	tmp, err := os.CreateTemp("", "mpcrm-download-*")
	if err != nil {
		return nil, false, err
	}
	name := tmp.Name()
	defer func() {
		if err != nil {
			_ = os.Remove(name)
		}
	}()
	if err = tmp.Close(); err != nil {
		return nil, false, err
	}
	digest, err := s.driver.Get(ctx, c.Config, blobKey(f), name, f.Size)
	if err != nil {
		badCopy := ctx.Err() == nil && !errors.Is(err, ErrLocalStaging) &&
			!errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded)
		return nil, badCopy, err
	}
	tmp, err = os.Open(name)
	if err != nil {
		return nil, false, err
	}
	defer func() {
		if err != nil {
			_ = tmp.Close()
		}
	}()
	info, err := tmp.Stat()
	if err != nil {
		return nil, false, err
	}
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	if !info.Mode().IsRegular() || info.Size() != f.Size {
		return nil, true, ErrUnavailable
	}
	if digest != f.SHA256 {
		return nil, true, ErrUnavailable
	}
	return &stagedFile{tmp}, false, nil
}

// Download consults this file's recorded destinations, even after reassignment.
// The caller must Close the result to release its private temporary file.
func (s *Service) Download(ctx context.Context, purpose, id string) (File, io.ReadCloser, error) {
	if !ValidPurpose(purpose) || !identity.Valid(id) {
		return File{}, nil, ErrInvalid
	}
	f, err := s.repo.GetFile(ctx, id)
	if err != nil {
		return File{}, nil, err
	}
	if f.Purpose != purpose {
		return File{}, nil, ErrNotFound
	}
	body, err := s.downloadFile(ctx, f)
	if err != nil {
		return File{}, nil, err
	}
	return f, body, nil
}

func (s *Service) downloadFile(ctx context.Context, f File) (*stagedFile, error) {
	body, err := s.downloadPlacement(ctx, f)
	// A move can retire the old key between a metadata read and the GET.
	if err != nil && f.BlobKey != "" && ctx.Err() == nil {
		current, e := s.repo.GetFile(ctx, f.ID)
		if e == nil && current.BlobKey != f.BlobKey && current.Purpose == f.Purpose && current.SHA256 == f.SHA256 && current.Size == f.Size {
			return s.downloadPlacement(ctx, current)
		}
	}
	return body, err
}

func (s *Service) downloadPlacement(ctx context.Context, f File) (*stagedFile, error) {
	ids := [2]string{f.PrimaryID, f.ReplicaID}
	if !f.PrimaryReady && f.ReplicaReady {
		ids[0], ids[1] = ids[1], ids[0]
	}
	for _, target := range ids {
		if target == "" {
			continue
		}
		body, bad, err := s.verifiedCopy(ctx, f, target)
		if err == nil {
			return body, nil
		}
		if err = ctx.Err(); err != nil {
			return nil, err
		}
		if bad {
			s.markMissing(ctx, f, target)
		}
	}
	return nil, ErrUnavailable
}

func (s *Service) markMissing(ctx context.Context, f File, target string) {
	first, err := s.repo.MarkMissing(ctx, f.ID, target, f.BlobKey)
	if err != nil {
		s.log.Printf("file storage: could not record missing copy (purpose=%s connection=%s)", f.Purpose, target)
		return
	}
	if first {
		s.logMissing(f.Purpose, target)
	}
}
