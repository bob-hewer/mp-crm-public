package postgres

// BackgroundSlots limits simultaneous handlers independently of the size of the
// queue backlog. Leave connections available for ordinary CRM traffic.
func (s *Service) BackgroundSlots() int {
	return backgroundSlots(int(s.sessionPool.Config().MaxConns))
}

// The smallest default pgx pool has four connections. Keep two for normal
// traffic while allowing both initial workflow queues to make progress.
func backgroundSlots(poolSize int) int { return max(1, min(8, poolSize-2)) }
