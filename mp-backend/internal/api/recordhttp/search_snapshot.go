package recordhttp

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strconv"

	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

const maxSearchSnapshotBytes = 100 << 20

// Buffer small searches in memory and spool larger ones privately. No bytes
// reach the browser until the read transaction commits, and a slow connection
// cannot keep the transaction open.
type searchSnapshot struct {
	buffer bytes.Buffer
	file   *os.File
	remove bool
	size   int64
}

func (h *Handler) searchSnapshot(ctx context.Context, p iam.Principal, q records.Search) (Result, error) {
	repo, ok := h.Repository.(records.SearchSnapshotRepository)
	if !ok {
		return Result{}, records.ErrUnavailable
	}
	s := new(searchSnapshot)
	// Transfer ownership to WriteStream only after a complete response.
	ready := false
	defer func() {
		if !ready {
			s.close()
		}
	}()
	var totals records.SearchTotals
	s.buffer.WriteString(`{"items":[`)
	enc := json.NewEncoder(&s.buffer)
	err := repo.SearchSnapshot(ctx, p, q, func(item records.SearchItem) error {
		if totals.Records+totals.Tasks > 0 {
			s.buffer.WriteByte(',')
		}
		if item.Object == "Task" {
			totals.Tasks++
		} else {
			totals.Records++
		}
		if err := enc.Encode(item); err != nil {
			return err
		}
		if s.buffer.Len() >= 64<<10 {
			return s.flush()
		}
		return nil
	})
	if err != nil {
		return Result{}, err
	}
	s.buffer.WriteString(`],"totals":`)
	if err := enc.Encode(totals); err != nil {
		return Result{}, err
	}
	s.buffer.WriteByte('}')
	if s.length() > maxSearchSnapshotBytes {
		return Result{}, records.ErrQueryTooLarge
	}
	ready = true
	return Result{http.StatusOK, s}, nil
}

func (s *searchSnapshot) length() int64 {
	return s.size + int64(s.buffer.Len())
}

func (s *searchSnapshot) flush() error {
	if s.length() > maxSearchSnapshotBytes {
		return records.ErrQueryTooLarge
	}
	if s.file == nil {
		file, err := os.CreateTemp("", "mpcrm-search-*")
		if err != nil {
			return err
		}
		s.file = file
		// Unlink immediately on Unix. Other platforms remove it on close.
		s.remove = os.Remove(file.Name()) != nil
	}
	n, err := s.buffer.WriteTo(s.file)
	s.size += n
	return err
}

func (s *searchSnapshot) close() {
	if s.file != nil {
		_ = s.file.Close()
		if s.remove {
			_ = os.Remove(s.file.Name())
		}
	}
}

func (s *searchSnapshot) send(w http.ResponseWriter) {
	defer s.close()
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Content-Length", strconv.FormatInt(s.length(), 10))
	w.Header().Set("Cache-Control", "no-store")
	if s.file != nil {
		if _, err := io.Copy(w, io.NewSectionReader(s.file, 0, s.size)); err != nil {
			return
		}
	}
	_, _ = s.buffer.WriteTo(w)
}
