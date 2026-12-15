// Package redis owns the application's authenticated Redis client.
package redis

import (
	"context"
	"errors"
	"net"
	"strconv"
	"time"

	goredis "github.com/redis/go-redis/v9"
	"github.com/redis/go-redis/v9/logging"

	"mpcrm/internal/config"
)

// ErrUnavailable identifies a failed connection probe without exposing driver diagnostics.
var ErrUnavailable = errors.New("Redis unavailable")

const probeTimeout = 3 * time.Second

type client interface {
	Ping(context.Context) *goredis.StatusCmd
	Close() error
}

type Service struct {
	client        client
	sessionClient *goredis.Client
}

func Open(ctx context.Context, cfg config.RedisConfig) (*Service, error) {
	// Driver logs can include server-provided errors from the AUTH handshake.
	// go-redis exposes a process-wide logger. Report sanitized failures here.
	logging.Disable()
	c := goredis.NewClient(&goredis.Options{
		Addr: net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.Port)), Password: cfg.Password,
		ContextTimeoutEnabled: true, DialTimeout: probeTimeout, ReadTimeout: probeTimeout,
		WriteTimeout: probeTimeout, DialerRetries: 1, MaxRetries: -1,
	})
	s := &Service{client: c, sessionClient: c}
	if err := s.ping(ctx); err != nil {
		_ = c.Close()
		return nil, err
	}
	return s, nil
}

func (s *Service) Close() error { return s.client.Close() }

func (s *Service) ping(ctx context.Context) error {
	check, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	if reply, err := s.client.Ping(check).Result(); err != nil || reply != "PONG" {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return ErrUnavailable
	}
	return nil
}
