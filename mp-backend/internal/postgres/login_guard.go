package postgres

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"net/netip"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/core/records/identity"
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
// sign-ins leave immediately. Reset invalidates the active admission, so a
// verifier admitted before an operator reset cannot reapply old failures.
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
		return r.loginLimits.Rejection(now, s, nil)
	}
	return nil
}

// AttemptLogin is the verifier-only operation. Browser authentication also
// requires the exact version that must still match during session creation.
func (r *AccountRepository) AttemptLogin(ctx context.Context, ip netip.Addr, login string, verify func(string, string) (bool, error)) (string, error) {
	verified, err := r.AttemptPasswordLogin(ctx, ip, login, verify)
	return verified.SubjectID, err
}

// Keep exclusive admission across processes without retaining an open
// transaction or a pooled connection while Argon2id runs. Only the original
// token can record a result. Crashed workers lose admission after one minute.
func (r *AccountRepository) AttemptPasswordLogin(ctx context.Context, ip netip.Addr, identifier string, verify func(string, string) (bool, error)) (iam.VerifiedLogin, error) {
	addr, ok := iam.LoginAddress(ip)
	if !ok || verify == nil {
		return iam.VerifiedLogin{}, errors.New("invalid login verifier or source address")
	}
	ipKey := loginLockKey("ip", addr.String())
	keys := [][]byte{ipKey[:]}
	var login string
	var key [32]byte
	token := identity.New()
	var oldIP iam.LoginIPState
	var oldName iam.LoginNameState
	var now time.Time
	var c credentialSnapshot
	err := pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		if err := lockLoginKey(ctx, tx, ipKey, false); err != nil {
			return err
		}
		var err error
		oldIP, now, err = readLoginIP(ctx, tx, addr)
		if err != nil {
			return err
		}
		if oldIP.Blocked(now) {
			return r.loginLimits.Rejection(now, oldIP, nil)
		}
		if identifier != "" {
			login, err = canonicalLogin(ctx, tx, identifier)
			if err != nil {
				return err
			}
			key = loginLockKey("name", login)
			keys = append(keys, key[:])
			if err := lockLoginKey(ctx, tx, key, false); err != nil {
				return err
			}
			oldName, err = readLoginName(ctx, tx, key[:])
			if err != nil {
				return err
			}
			if oldName.Blocked(now) {
				return r.loginLimits.Rejection(now, oldIP, &oldName)
			}
			c, err = readCredential(ctx, tx, login)
			if err != nil && !errors.Is(err, iam.ErrInvalidCredential) {
				return err
			}
		}
		tag, err := tx.Exec(ctx, `INSERT INTO `+loginAdmissions+` AS a(digest,token,deadline)
 SELECT k,$2,clock_timestamp()+interval '1 minute' FROM unnest($1::bytea[]) k
 ON CONFLICT(digest) DO UPDATE SET token=excluded.token,deadline=excluded.deadline
 WHERE a.deadline<=clock_timestamp()`, keys, token)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != int64(len(keys)) {
			return iam.ErrLoginThrottled
		}
		_, err = tx.Exec(ctx, `DELETE FROM `+loginAdmissions+` WHERE digest IN
 (SELECT digest FROM `+loginAdmissions+` WHERE deadline<statement_timestamp() LIMIT 8 FOR UPDATE SKIP LOCKED)`)
		return err
	})
	if err != nil {
		return iam.VerifiedLogin{}, err
	}
	match, verifyErr := verify(c.id, c.verifier)
	// A disconnected request must not erase a completed failure. A canceled
	// verification with no result releases admission without counting it.
	finish, cancel := context.WithTimeout(context.WithoutCancel(ctx), probeTimeout)
	defer cancel()
	tx, err := r.pool.Begin(finish)
	if err != nil {
		return iam.VerifiedLogin{}, err
	}
	defer tx.Rollback(finish)
	if err = lockLoginKey(finish, tx, ipKey, true); err != nil {
		return iam.VerifiedLogin{}, err
	}
	if login != "" {
		if err = lockLoginKey(finish, tx, key, true); err != nil {
			return iam.VerifiedLogin{}, err
		}
	}
	tag, err := tx.Exec(finish, `DELETE FROM `+loginAdmissions+` WHERE digest=ANY($1::bytea[]) AND token=$2 AND deadline>clock_timestamp()`, keys, token)
	if err != nil {
		return iam.VerifiedLogin{}, err
	}
	if tag.RowsAffected() != int64(len(keys)) {
		verifyErr = iam.ErrLoginThrottled
	}
	if verifyErr == nil && match && c.id != "" {
		var current bool
		err = tx.QueryRow(finish, `SELECT EXISTS(SELECT FROM `+activeHuman+`
 WHERE u.id=$1 AND c.version=$2 AND u.`+attr("login")+`=$3 AND ($3=$4 OR c.email=$4)
 FOR SHARE OF u,i,c)`, c.id, c.version, login, identifier).Scan(&current)
		if err != nil {
			return iam.VerifiedLogin{}, err
		}
		if !current {
			verifyErr = iam.ErrInvalidCredential
		}
	}
	if verifyErr != nil {
		if err = tx.Commit(finish); err != nil {
			return iam.VerifiedLogin{}, err
		}
		return iam.VerifiedLogin{}, verifyErr
	}
	success := match && c.id != ""
	var nextIP iam.LoginIPState
	var nextName iam.LoginNameState
	if success {
		nextIP = oldIP.Succeeded()
		nextName = oldName.Succeeded()
	} else {
		if err = tx.QueryRow(finish, `SELECT clock_timestamp()`).Scan(&now); err != nil {
			return iam.VerifiedLogin{}, err
		}
		nextIP = oldIP.Failed(now, r.loginLimits)
		if login != "" {
			nextName = oldName.Failed(now, r.loginLimits)
		}
	}
	if err = saveLoginIP(finish, tx, addr, oldIP, nextIP); err != nil {
		return iam.VerifiedLogin{}, err
	}
	if login != "" {
		if err = saveLoginName(finish, tx, key[:], oldName, nextName); err != nil {
			return iam.VerifiedLogin{}, err
		}
	}
	if err = tx.Commit(finish); err != nil {
		return iam.VerifiedLogin{}, err
	}
	if !success {
		if login == "" {
			return iam.VerifiedLogin{}, r.loginLimits.Rejection(now, nextIP, nil)
		}
		return iam.VerifiedLogin{}, r.loginLimits.Rejection(now, nextIP, &nextName)
	}
	return iam.VerifiedLogin{SubjectID: c.id, Version: c.version}, nil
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
		ipKey := loginLockKey("ip", addr.String())
		if err := lockLoginKey(ctx, tx, ipKey, true); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "DELETE FROM "+loginAdmissions+" WHERE digest=$1", ipKey[:]); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `WITH prev AS (DELETE FROM `+loginIPs+` WHERE address=$1
  RETURNING address,stage,failures,blocked_until)
  INSERT INTO `+loginResets+` (address,actor,previous_stage,previous_failures,previous_until)
  SELECT address,$2,stage,failures,blocked_until FROM prev`, addr.String(), id)
		return err
	})
}
