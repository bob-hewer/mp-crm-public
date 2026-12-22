// Package postgres owns the application's PostgreSQL pool.
package postgres

import (
	"context"
	"errors"
	"net"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"mpcrm/internal/config"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
	storagepg "mpcrm/internal/core/storage/postgres"
	"mpcrm/internal/migrations"
)

// ErrUnavailable identifies a failed connection probe without exposing driver diagnostics.
var ErrUnavailable = errors.New("PostgreSQL unavailable")

const probeTimeout = 3 * time.Second

type pool interface {
	Ping(context.Context) error
	Close()
}

type Service struct {
	kanban       *records.KanbanCapabilities
	restoreFiles *storage.Service
	pool         pool
	sessionPool  *pgxpool.Pool
	recordModel  atomic.Pointer[recordModel]
}

// Open verifies the credentials and database before publishing the pool.
func Open(ctx context.Context, cfg config.PostgresConfig) (*Service, error) {
	address := url.URL{Scheme: "postgres", User: url.User(cfg.User),
		Host: net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.Port)), Path: "/" + cfg.Database}
	settings, err := pgxpool.ParseConfig(address.String())
	if err != nil {
		return nil, ErrUnavailable
	}
	// Keep the password out of the DSN and driver parse diagnostics.
	settings.ConnConfig.Password = cfg.Password
	settings.ConnConfig.ConnectTimeout = probeTimeout
	// Put this on ConnConfig so independent connections derived from this pool
	// (including the session change listener) inherit the same namespace rules.
	settings.ConnConfig.AfterConnect = configureSearchPath
	pool, err := pgxpool.NewWithConfig(ctx, settings)
	if err != nil {
		return nil, ErrUnavailable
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
		return ErrUnavailable
	}
	return nil
}

const recordNamespace = "mpcrm_records"

// Exclude private CRM namespaces before and after the tables are installed.
// Otherwise creation can silently change the schema used by existing sessions.
func configureSearchPath(ctx context.Context, conn *pgconn.PgConn) error {
	result := conn.ExecParams(ctx, "SELECT pg_catalog.current_setting('search_path'), CURRENT_USER", nil, nil, nil, nil).Read()
	if result.Err != nil {
		return result.Err
	}
	row := result.Rows[0]
	original := string(row[0])
	path := excludeMetadataSearchPath(original, string(row[1]))
	if path == original {
		return nil
	}
	return conn.ExecParams(ctx, "SELECT pg_catalog.set_config('search_path',$1,false)", [][]byte{[]byte(path)}, nil, nil, nil).Read().Err
}

func excludeMetadataSearchPath(path, user string) string {
	var kept []string
	quoted, removed := false, false
	start := 0
	// PostgreSQL has already validated this identifier list. Commas inside a
	// quoted name are data; a doubled quote leaves the quoting state unchanged.
	for i := 0; i <= len(path); i++ {
		if i < len(path) {
			if path[i] == '"' {
				quoted = !quoted
			}
			if path[i] != ',' || quoted {
				continue
			}
		}
		token := strings.Trim(path[start:i], " \t\n\r\f\v")
		start = i + 1
		reserved := false
		for _, ns := range []string{migrations.Namespace, accountNamespace, recordNamespace, storagepg.Namespace, jobNamespace} {
			if strings.EqualFold(token, ns) || token == `"`+ns+`"` ||
				(user == ns && (strings.EqualFold(token, "$user") || token == `"$user"`)) {
				reserved = true
				break
			}
		}
		if reserved {
			removed = true
			continue
		}
		kept = append(kept, token)
	}
	if !removed {
		return path
	}
	return strings.Join(kept, ", ")
}
