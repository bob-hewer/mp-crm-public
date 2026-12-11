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
// invitation redemption and seal. Account creation enforces the password policy.
// CreateInvitedAccount must bind a live, unused invitation to the intended login
// and grant only its authorized membership. Invite validation and redemption are atomic.
type RegistrationTx interface {
	RegistrationReader
	CreateAdministrator(ctx context.Context, login, password string) error
	CreateInvitedAccount(ctx context.Context, login, password, invitationKey string) error
	SealRegistration(context.Context) error
}
type RegistrationStore interface {
	RegistrationReader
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
	return r.store.WithRegistrationLock(ctx, func(tx RegistrationTx) error {
		if key != nil {
			if err := tx.CreateInvitedAccount(ctx, login, password, *key); err != nil {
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
			if err := tx.CreateAdministrator(ctx, login, password); err != nil {
				return err
			}
		}
		// An idempotent, permanent installation marker survives deleting all users.
		return tx.SealRegistration(ctx)
	})
}
