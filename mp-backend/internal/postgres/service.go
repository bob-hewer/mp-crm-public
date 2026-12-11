// Package postgres owns the application's PostgreSQL pool.
package postgres

import (
	"context"
	"net"
	"net/url"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"mpcrm/internal/cli"
	"mpcrm/internal/config"
)

const probeTimeout = 3 * time.Second

type pool interface {
	Ping(context.Context) error
	Close()
}

type Service struct {
	pool        pool
	sessionPool *pgxpool.Pool
}

// Open verifies the credentials and database before publishing the pool.
func Open(ctx context.Context, cfg config.PostgresConfig) (*Service, error) {
	address := url.URL{Scheme: "postgres", User: url.User(cfg.User),
		Host: net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.Port)), Path: "/" + cfg.Database}
	settings, err := pgxpool.ParseConfig(address.String())
	if err != nil {
		return nil, unavailable()
	}
	// Keep the password out of the DSN and driver parse diagnostics.
	settings.ConnConfig.Password = cfg.Password
	settings.ConnConfig.ConnectTimeout = probeTimeout
	pool, err := pgxpool.NewWithConfig(ctx, settings)
	if err != nil {
		return nil, unavailable()
	}
	s := &Service{pool: pool, sessionPool: pool}
	if err := s.ping(ctx); err != nil {
		pool.Close()
		return nil, err
	}
	return s, nil
}

func (s *Service) Close() error {
	s.pool.Close()
	return nil
}

func (s *Service) ping(ctx context.Context) error {
	check, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	if err := s.pool.Ping(check); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return unavailable()
	}
	return nil
}

func unavailable() error {
	return &cli.CommandError{Code: "POSTGRES_UNAVAILABLE", Message: "PostgreSQL is unavailable.", ExitCode: 1}
}
