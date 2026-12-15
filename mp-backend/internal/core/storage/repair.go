package storage

import (
	"context"
	"errors"
	"fmt"
	"time"

	"mpcrm/internal/core/jobs"
)

const (
	RepairKind         = "storage.repair"
	warningPoll        = 15 * time.Second
	warningLease       = 30 * time.Second
	maxWarningsPerScan = 32
)

// RepairJob is idempotent across lost acknowledgements. Each occurrence of a
// missing copy has its own job ID, including later incidents for the same file.
func (s *Service) RepairJob(ctx context.Context, j jobs.Job) (jobs.Step, error) {
	repair, err := s.repo.RepairForJob(ctx, j.ID)
	if errors.Is(err, ErrNotFound) {
		return jobs.Step{Done: true}, nil
	}
	if err != nil {
		return jobs.Step{}, errors.Join(jobs.ErrKeepRetrying, err)
	}
	if !s.recoverCopy(ctx, repair) {
		return jobs.Step{}, jobs.ErrKeepRetrying
	}
	if err := jobs.BeginAtomicStep(ctx); err != nil {
		return jobs.Step{}, err
	}
	if err = s.repo.CompleteJobRepair(ctx, j, repair); err != nil {
		return jobs.Step{}, errors.Join(jobs.ErrKeepRetrying, err)
	}
	return jobs.Step{Done: true, Processed: 1, Committed: true}, nil
}

func (s *Service) recoverCopy(ctx context.Context, j Repair) bool {
	f := j.File
	peer := f.PrimaryID
	if j.TargetID == peer {
		peer = f.ReplicaID
	}
	// A failed read can be transient and this destination may contain the last
	// remaining copy. Verify it directly before requiring any other destination.
	if data, _, err := s.verifiedCopy(ctx, f, j.TargetID); err == nil {
		_ = data.Close()
		return true
	}
	if ctx.Err() != nil {
		return false
	}
	if peer != "" {
		src, bad, err := s.verifiedCopy(ctx, f, peer)
		if err == nil {
			defer src.Close()
			return s.ensureRepairFolder(ctx, f, j.TargetID) == nil && s.put(ctx, j.TargetID, blobKey(f), src.Name(), f.Size) == nil
		}
		if bad && ctx.Err() == nil {
			s.markMissing(ctx, f, peer)
		}
	}
	// The folder may have been renamed outside CRM. Discovery is a last
	// resort after the normal copy and replica have both failed.
	src := s.renamedRecordCopy(ctx, f, j.TargetID)
	if src == nil {
		return false
	}
	defer src.Close()
	if s.ensureRepairFolder(ctx, f, j.TargetID) != nil {
		return false
	}
	if err := s.put(ctx, j.TargetID, blobKey(f), src.Name(), f.Size); err != nil {
		return false
	}
	check, _, err := s.verifiedCopy(ctx, f, j.TargetID)
	if err != nil {
		return false
	}
	_ = check.Close()
	return true
}

// Monitor incidents separately from transfers. A slow provider or a long repair
// queue must not hold up the administrator's first warning.
func (s *Service) MonitorWarnings(ctx context.Context) {
	ticker := time.NewTicker(warningPoll)
	defer ticker.Stop()
	var failed bool
	for ctx.Err() == nil {
		err := s.scanWarnings(ctx)
		if err != nil && !failed && ctx.Err() == nil {
			s.log.Print("file storage: incident warnings could not be delivered")
		}
		failed = err != nil
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// A persisted lease lets another process retry if this one stops. Acknowledge
// only after the logger accepts the notice. A crash between those actions can
// repeat a warning, but cannot permanently silence an ongoing incident.
func (s *Service) scanWarnings(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	for range maxWarningsPerScan {
		w, err := s.repo.ClaimWarning(ctx, s.now(), warningLease)
		if errors.Is(err, ErrNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		if err = s.log.Output(2, fmt.Sprintf("file storage: destination unavailable for one hour, administrator intervention required (purpose=%s connection=%s)", w.Purpose, w.TargetID)); err != nil {
			return err
		}
		if err = s.repo.AcknowledgeWarning(ctx, w); err != nil && !errors.Is(err, ErrLeaseLost) {
			return err
		}
	}
	return nil
}
