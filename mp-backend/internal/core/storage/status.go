package storage

import (
	"context"
	"sync"
	"time"
)

type ConnectionStatus struct {
	ID            string `json:"id"`
	Type          string `json:"type"`
	Health        string `json:"health"`
	Reachable     bool   `json:"reachable"`
	PendingCopies int64  `json:"pendingCopies"`
}
type PurposeStatus struct {
	Purpose string            `json:"purpose"`
	Primary *ConnectionStatus `json:"primary"`
	Replica *ConnectionStatus `json:"replica"`
}

// ProbeConnection checks only the selected provider, including an unassigned
// one. A failed read-only probe is a result, not a provider error to expose.
func (s *Service) ProbeConnection(ctx context.Context, id string) (bool, error) {
	c, err := s.repo.GetConnection(ctx, id)
	if err != nil {
		return false, err
	}
	return s.driver.Probe(ctx, c.Config) == nil, nil
}

// Probe a given connection once per invocation, even if several purposes use it.
// Independent connections are checked in parallel to bound the command's latency.
func (s *Service) Status(ctx context.Context, purpose string) ([]PurposeStatus, error) {
	all := Purposes()
	purposes := all[:]
	if purpose != "" {
		if !ValidPurpose(purpose) {
			return nil, ErrInvalid
		}
		purposes = []string{purpose}
	}
	as := make([]Assignment, 0, len(purposes))
	byID := map[string]Connection{}
	for _, p := range purposes {
		a, err := s.repo.GetAssignment(ctx, p)
		if err != nil {
			return nil, err
		}
		as = append(as, a)
		for _, id := range []string{a.PrimaryID, a.ReplicaID} {
			if id == "" {
				continue
			}
			if _, ok := byID[id]; !ok {
				c, err := s.repo.GetConnection(ctx, id)
				if err != nil {
					return nil, err
				}
				byID[id] = c
			}
		}
	}
	type probe struct {
		id string
		up bool
	}
	results := make(chan probe, len(byID))
	var group sync.WaitGroup
	for id, c := range byID {
		group.Go(func() {
			ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
			defer cancel()
			results <- probe{id, s.driver.Probe(ctx, c.Config) == nil}
		})
	}
	group.Wait()
	close(results)
	reachable := map[string]bool{}
	for r := range results {
		reachable[r.id] = r.up
	}
	side := func(p, id string) (*ConnectionStatus, error) {
		if id == "" {
			return nil, nil
		}
		count, aged, err := s.repo.RepairStatus(ctx, p, id)
		if err != nil {
			return nil, err
		}
		up := reachable[id]
		health := "healthy"
		if !up || aged {
			health = "unavailable"
		} else if count > 0 {
			health = "degraded"
		}
		return &ConnectionStatus{ID: id, Type: byID[id].Type, Reachable: up, Health: health, PendingCopies: count}, nil
	}
	items := make([]PurposeStatus, 0, len(as))
	for _, a := range as {
		i := PurposeStatus{Purpose: a.Purpose}
		var err error
		if i.Primary, err = side(a.Purpose, a.PrimaryID); err != nil {
			return nil, err
		}
		if i.Replica, err = side(a.Purpose, a.ReplicaID); err != nil {
			return nil, err
		}
		items = append(items, i)
	}
	return items, nil
}
