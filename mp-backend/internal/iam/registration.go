package iam

import (
	"context"
	"errors"
)

var (
	ErrInvitationRequired  = errors.New("open registration is closed")
	ErrInvalidInvitation   = errors.New("invalid or expired invitation")
	ErrInvalidRegistration = errors.New("invalid registration details")
)

// The zero value never enables administrator creation. Technical state such as
// install markers, migrations and session challenges is not CRM business data.
type RegistrationState struct {
	NeverCompleted bool
	NoUsers        bool
	NoBusinessData bool
}

func (s RegistrationState) firstAdminAvailable() bool {
	return s.NeverCompleted && s.NoUsers && s.NoBusinessData
}

type RegistrationReader interface {
	State(context.Context) (RegistrationState, error)
}

// RegistrationTx uses the same durable transaction for the account, its grants,
// invitation redemption and seal. Account creation receives only a verifier.
// CreateInvitedAccount must bind a live, unused invitation to the intended login
// and grant only its authorized membership. Invite validation and redemption are atomic.
type RegistrationTx interface {
	RegistrationReader
	CreateAdministrator(ctx context.Context, login, verifier string) error
	CreateInvitedAccount(ctx context.Context, login, verifier, invitationKey string) error
	SealRegistration(context.Context) error
}
type RegistrationStore interface {
	RegistrationReader
	// A cheap preliminary check keeps invalid requests out of the hash
	// worker pool. Only the transaction can actually redeem an invitation.
	CheckInvitation(ctx context.Context, login, key string) error
	// Also serialize initial account creation and CRM data imports/writes against
	// this transaction. A lock on a user row cannot protect an empty installation.
	// Roll back all mutations if fn returns an error.
	WithRegistrationLock(ctx context.Context, fn func(RegistrationTx) error) error
}
type Registration struct{ store RegistrationStore }

func NewRegistration(store RegistrationStore) *Registration { return &Registration{store: store} }

// Available is a hint for choosing the form. It confers no right to register.
func (r *Registration) Available(ctx context.Context) (bool, error) {
	s, err := r.store.State(ctx)
	return err == nil && s.firstAdminAvailable(), err
}
func (r *Registration) Register(ctx context.Context, login, password string, key *string) error {
	if login == "" || password == "" {
		return ErrInvalidRegistration
	}
	if key != nil && *key == "" {
		return ErrInvalidInvitation
	}
	// Avoid taking the registration lock, or any database connection, into
	// the password worker. Recheck eligibility inside the transaction.
	if key == nil {
		open, err := r.Available(ctx)
		if err != nil {
			return err
		}
		if !open {
			return ErrInvitationRequired
		}
	} else if err := r.store.CheckInvitation(ctx, login, *key); err != nil {
		return err
	}
	verifier, err := HashPassword(ctx, password)
	if err != nil {
		return err
	}
	return r.store.WithRegistrationLock(ctx, func(tx RegistrationTx) error {
		if key != nil {
			if err := tx.CreateInvitedAccount(ctx, login, verifier, *key); err != nil {
				return err
			}
		} else {
			state, err := tx.State(ctx)
			if err != nil {
				return err
			}
			if !state.firstAdminAvailable() {
				return ErrInvitationRequired
			}
			if err := tx.CreateAdministrator(ctx, login, verifier); err != nil {
				return err
			}
		}
		// An idempotent, permanent installation marker survives deleting all users.
		return tx.SealRegistration(ctx)
	})
}
