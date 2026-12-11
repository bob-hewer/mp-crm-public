package postgres

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"net/netip"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/iam"
)

// WithLoginLimits returns a view with the installation's password admission policy.
func (r *AccountRepository) WithLoginLimits(limits iam.LoginLimits) *AccountRepository {
	configured := *r
	if limits == (iam.LoginLimits{}) {
		limits = iam.DefaultLoginLimits()
	}
	configured.loginLimits = limits
	return &configured
}

func loginLockKey(kind, value string) [32]byte {
	return sha256.Sum256([]byte("mpcrm.iam.login." + kind + "\x00" + value))
}

// A transaction lock protects absent as well as existing counters. Busy
// sign-ins leave immediately instead of consuming a pool connection waiting
// for the expensive verification of a competing request. An operator resetting
// an address waits for the current verifier, so it cannot reapply old failures.
func lockLoginKey(ctx context.Context, tx pgx.Tx, key [32]byte, wait bool) error {
	n := int64(binary.BigEndian.Uint64(key[:8]))
	if wait {
		_, err := tx.Exec(ctx, `SELECT pg_catalog.pg_advisory_xact_lock($1)`, n)
		return err
	}
	var admitted bool
	if err := tx.QueryRow(ctx, `SELECT pg_catalog.pg_try_advisory_xact_lock($1)`, n).Scan(&admitted); err != nil {
		return err
	}
	if !admitted {
		return iam.ErrLoginThrottled
	}
	return nil
}

func readLoginIP(ctx context.Context, db rowReader, addr netip.Addr) (iam.LoginIPState, time.Time, error) {
	var s iam.LoginIPState
	var until *time.Time
	var now time.Time
	// A missing counter reads as the initial state, without creating a row for
	// every challenge or successful login. Use one clock for every CRM replica.
	err := db.QueryRow(ctx, `SELECT coalesce(ip.stage,0),coalesce(ip.failures,0),ip.blocked_until,clock_timestamp()
 FROM (VALUES(1)) anchor(n) LEFT JOIN `+loginIPs+` ip ON ip.address=$1`, addr.String()).Scan(&s.Stage, &s.Failures, &until, &now)
	if until != nil {
		s.Until = *until
	}
	return s, now, err
}

func readLoginName(ctx context.Context, tx pgx.Tx, key []byte) (iam.LoginNameState, error) {
	var s iam.LoginNameState
	var until *time.Time
	err := tx.QueryRow(ctx, `SELECT failures,blocked_until FROM `+loginNames+` WHERE digest=$1`, key).Scan(&s.Failures, &until)
	if errors.Is(err, pgx.ErrNoRows) {
		return s, nil
	}
	if until != nil {
		s.Until = *until
	}
	return s, err
}

func loginDeadline(t time.Time) *time.Time {
	if t.IsZero() {
		return nil
	}
	return &t
}

func saveLoginIP(ctx context.Context, tx pgx.Tx, addr netip.Addr, old, s iam.LoginIPState) error {
	if old == s {
		return nil
	}
	if s == (iam.LoginIPState{}) {
		_, err := tx.Exec(ctx, "DELETE FROM "+loginIPs+" WHERE address=$1", addr.String())
		return err
	}
	_, err := tx.Exec(ctx, `INSERT INTO `+loginIPs+` (address,stage,failures,blocked_until) VALUES ($1,$2,$3,$4)
 ON CONFLICT(address) DO UPDATE SET stage=excluded.stage, failures=excluded.failures, blocked_until=excluded.blocked_until`, addr.String(), s.Stage, s.Failures, loginDeadline(s.Until))
	return err
}

func saveLoginName(ctx context.Context, tx pgx.Tx, key []byte, old, s iam.LoginNameState) error {
	if old == s {
		return nil
	}
	if s == (iam.LoginNameState{}) {
		_, err := tx.Exec(ctx, "DELETE FROM "+loginNames+" WHERE digest=$1", key)
		return err
	}
	_, err := tx.Exec(ctx, `INSERT INTO `+loginNames+` (digest,failures,blocked_until) VALUES ($1,$2,$3)
 ON CONFLICT(digest) DO UPDATE SET failures=excluded.failures,blocked_until=excluded.blocked_until`, key, s.Failures, loginDeadline(s.Until))
	return err
}

func (r *AccountRepository) LoginIPAllowed(ctx context.Context, ip netip.Addr) error {
	addr, ok := iam.LoginAddress(ip)
	if !ok {
		return errors.New("missing login source address")
	}
	s, now, err := readLoginIP(ctx, r.pool, addr)
	if err != nil {
		return err
	}
	if s.Blocked(now) {
		return iam.ErrLoginThrottled
	}
	return nil
}

// AttemptLogin admits the request, checks credentials and records both
// streaks in one serialized operation. The caller issues a session only
// after this returns a verified identity and the state commit is confirmed.
func (r *AccountRepository) AttemptLogin(ctx context.Context, ip netip.Addr, login string, verify func(subject, hash string) (bool, error)) (string, error) {
	addr, ok := iam.LoginAddress(ip)
	if !ok || verify == nil {
		return "", errors.New("invalid login verifier or source address")
	}
	tx, err := r.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return "", err
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), probeTimeout)
		defer cancel()
		_ = tx.Rollback(cleanup)
	}()
	if err = lockLoginKey(ctx, tx, loginLockKey("ip", addr.String()), false); err != nil {
		return "", err
	}
	oldIP, now, err := readLoginIP(ctx, tx, addr)
	if err != nil {
		return "", err
	}
	if oldIP.Blocked(now) {
		return "", iam.ErrLoginThrottled
	}

	var oldName iam.LoginNameState
	var subject, hash string
	key := loginLockKey("name", login)
	if login != "" {
		if err = lockLoginKey(ctx, tx, key, false); err != nil {
			return "", err
		}
		oldName, err = readLoginName(ctx, tx, key[:])
		if err != nil {
			return "", err
		}
		if oldName.Blocked(now) {
			return "", iam.ErrLoginThrottled
		}
		subject, hash, err = lookupCredential(ctx, tx, login)
		if err != nil && !errors.Is(err, iam.ErrInvalidCredential) {
			return "", err
		}
	}
	match, err := verify(subject, hash)
	if err != nil {
		return "", err
	}
	success := match && subject != ""
	// Once a result is known the client may already have disconnected. Its
	// cancellation cannot undo the consecutive failure count. Only the short
	// database bookkeeping below continues independently of that request.
	finish, cancel := context.WithTimeout(context.WithoutCancel(ctx), probeTimeout)
	defer cancel()
	var nextIP iam.LoginIPState
	var nextName iam.LoginNameState
	var result error
	if success {
		nextIP = oldIP.Succeeded()
		nextName = oldName.Succeeded()
	} else {
		if err = tx.QueryRow(finish, `SELECT clock_timestamp()`).Scan(&now); err != nil {
			return "", err
		}
		nextIP = oldIP.Failed(now, r.loginLimits)
		result = iam.ErrInvalidCredential
		if login != "" {
			nextName = oldName.Failed(now, r.loginLimits)
		}
		if nextIP.Blocked(now) || nextName.Blocked(now) {
			result = iam.ErrLoginThrottled
		}
	}
	if err = saveLoginIP(finish, tx, addr, oldIP, nextIP); err != nil {
		return "", err
	}
	if login != "" {
		if err = saveLoginName(finish, tx, key[:], oldName, nextName); err != nil {
			return "", err
		}
	}
	if err = tx.Commit(finish); err != nil {
		return "", err
	}
	if result != nil {
		return "", result
	}
	return subject, nil
}

// A reset clears the previous stage as well as the current run. It does not
// exempt the address from future checks or change any account's cooldown.
func (r *AccountRepository) ResetLoginIP(ctx context.Context, actor iam.Principal, ip netip.Addr) error {
	return r.resetLoginIP(ctx, &actor, ip)
}
func (r *AccountRepository) ResetLoginIPAsOperator(ctx context.Context, ip netip.Addr) error {
	return r.resetLoginIP(ctx, nil, ip)
}
func (r *AccountRepository) resetLoginIP(ctx context.Context, actor *iam.Principal, ip netip.Addr) error {
	addr, ok := iam.LoginAddress(ip)
	if !ok {
		return errors.New("invalid login source address")
	}
	return pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		var id any
		if actor != nil {
			if err := lockAdministrator(ctx, tx, *actor, iam.ErrLoginResetForbidden); err != nil {
				return err
			}
			id = actor.SubjectID
		}
		if err := lockLoginKey(ctx, tx, loginLockKey("ip", addr.String()), true); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `WITH prev AS (DELETE FROM `+loginIPs+` WHERE address=$1
  RETURNING address,stage,failures,blocked_until)
  INSERT INTO `+loginResets+` (address,actor,previous_stage,previous_failures,previous_until)
  SELECT address,$2,stage,failures,blocked_until FROM prev`, addr.String(), id)
		return err
	})
}
