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

	"mpcrm/internal/core/records/identity"
)

const (
	MaxFileSize     int64 = 100 << 20
	transferTimeout       = 5 * time.Minute
)

var (
	ErrTooLarge    = errors.New("file exceeds storage size limit")
	ErrUnavailable = errors.New("file storage unavailable")
	// ErrLocalStaging reports a failure writing the private download destination.
	ErrLocalStaging = fmt.Errorf("%w: local download staging failed", ErrUnavailable)
)

// Driver arguments are server-generated blob keys and private staging paths.
// Implementations must honor cancellation and enforce MaxFileSize on reads.
// Get reports local destination failures as ErrLocalStaging. Other transfer
// failures can make the source unavailable for verification or repair.
type Driver interface {
	Put(context.Context, Config, string, string) error
	Get(context.Context, Config, string, string) error
	Probe(context.Context, Config) error
}

type Service struct {
	repo   Repository
	driver Driver
	log    *log.Logger
	now    func() time.Time
}

func NewService(repo Repository, driver Driver, logger *log.Logger) *Service {
	if logger == nil {
		logger = log.Default()
	}
	return &Service{repo: repo, driver: driver, log: logger, now: time.Now}
}

// cancelReader checks cancellation between chunks, including while hashing a staged file.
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
	if !ValidPurpose(purpose) || src == nil {
		return File{}, ErrInvalid
	}
	a, err := s.repo.GetAssignment(ctx, purpose)
	if err != nil {
		return File{}, err
	}
	path, digest, size, err := stageUpload(ctx, src, MaxFileSize)
	if err != nil {
		return File{}, err
	}
	defer os.Remove(path)
	f := File{ID: identity.New(), Purpose: purpose, SHA256: digest, Size: size, PrimaryID: a.PrimaryID, ReplicaID: a.ReplicaID}
	key := blobKey(f)
	var writes sync.WaitGroup
	writes.Go(func() { f.PrimaryReady = s.put(ctx, a.PrimaryID, key, path) == nil })
	if a.ReplicaID != "" {
		writes.Go(func() { f.ReplicaReady = s.put(ctx, a.ReplicaID, key, path) == nil })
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

func blobKey(f File) string { return f.Purpose + "/" + f.ID }

func (s *Service) logMissing(purpose, id string) {
	s.log.Printf("file storage: copy unavailable, repair queued (purpose=%s connection=%s)", purpose, id)
}

func (s *Service) put(ctx context.Context, id, key, path string) error {
	ctx, cancel := context.WithTimeout(ctx, transferTimeout)
	defer cancel()
	c, err := s.repo.GetConnection(ctx, id)
	if err != nil {
		return err
	}
	return s.driver.Put(ctx, c.Config, key, path)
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
	if err = s.driver.Get(ctx, c.Config, blobKey(f), name); err != nil {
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
	if !info.Mode().IsRegular() || info.Size() != f.Size || f.Size > MaxFileSize || f.Size < 0 {
		return nil, true, ErrUnavailable
	}
	hash := sha256.New()
	n, err := io.Copy(hash, io.LimitReader(cancelReader{ctx, tmp}, f.Size+1))
	if err != nil {
		return nil, false, err
	}
	if n != f.Size || hex.EncodeToString(hash.Sum(nil)) != f.SHA256 {
		return nil, true, ErrUnavailable
	}
	if _, err = tmp.Seek(0, io.SeekStart); err != nil {
		return nil, false, err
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
			return f, body, nil
		}
		if err = ctx.Err(); err != nil {
			return File{}, nil, err
		}
		if bad {
			s.markMissing(ctx, f, target)
		}
	}
	return File{}, nil, ErrUnavailable
}

func (s *Service) markMissing(ctx context.Context, f File, target string) {
	first, err := s.repo.MarkMissing(ctx, f.ID, target)
	if err != nil {
		s.log.Printf("file storage: could not record missing copy (purpose=%s connection=%s)", f.Purpose, target)
		return
	}
	if first {
		s.logMissing(f.Purpose, target)
	}
}
