package iam

import (
	"context"
	"errors"
	"strings"
)

var (
	ErrInvitationRequired   = errors.New("open registration is closed")
	ErrInvalidInvitation    = errors.New("invalid or expired invitation")
	ErrInvalidRegistration  = errors.New("invalid registration details")
	ErrRegistrationConflict = errors.New("registration identifier in use")
)

type RegistrationIdentity struct {
	Login, Email, Name string
}

// Exactly one identifier is fixed by the issuer. Email invitations allow
// the recipient to choose a username. Older username invitations fix it.
type InvitationTarget struct {
	Login string `json:"login,omitempty"`
	Email string `json:"email,omitempty"`
}

type RegistrationError struct {
	Field string
	Err   error
}

func (e *RegistrationError) Error() string { return e.Field + ": " + e.Err.Error() }
func (e *RegistrationError) Unwrap() error { return e.Err }

func invalidRegistrationField(field string) error {
	return &RegistrationError{Field: field, Err: ErrInvalidRegistration}
}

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
// CreateInvitedAccount must bind a live, unused invitation to the intended identifier
// and grant only its authorized membership. Invite validation and redemption are atomic.
type RegistrationTx interface {
	RegistrationReader
	CreateAdministrator(ctx context.Context, identity RegistrationIdentity, verifier string) error
	CreateInvitedAccount(ctx context.Context, identity RegistrationIdentity, verifier, invitationKey string) error
	SealRegistration(context.Context) error
}
type RegistrationStore interface {
	RegistrationReader
	// A cheap preliminary check keeps invalid requests out of the hash
	// worker pool. Only the transaction can actually redeem an invitation.
	InvitationTarget(ctx context.Context, key string) (string, error)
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

func (r *Registration) PreviewInvitation(ctx context.Context, key string) (InvitationTarget, error) {
	if key == "" {
		return InvitationTarget{}, ErrInvalidInvitation
	}
	target, err := r.store.InvitationTarget(ctx, key)
	if err != nil {
		return InvitationTarget{}, err
	}
	if target == "" {
		return InvitationTarget{}, ErrInvalidInvitation
	}
	if strings.Contains(target, "@") {
		return InvitationTarget{Email: target}, nil
	}
	return InvitationTarget{Login: target}, nil
}

// Existing automation provisions an account with a single identifier.
func (r *Registration) Register(ctx context.Context, login, password string, key *string) error {
	normalized, err := NormalizeLogin(login)
	if err != nil {
		return err
	}
	identity := RegistrationIdentity{Login: normalized, Name: normalized}
	if strings.Contains(normalized, "@") {
		identity.Email = normalized
	}
	return r.register(ctx, identity, password, key)
}

func (r *Registration) RegisterProfile(ctx context.Context, input RegistrationIdentity, password string, key *string) error {
	name, err := displayName(input.Name)
	if err != nil {
		return invalidRegistrationField("name")
	}
	email, err := NormalizeLogin(input.Email)
	if err != nil || !strings.Contains(email, "@") {
		return invalidRegistrationField("email")
	}
	login, err := NormalizeLogin(input.Login)
	if err != nil || !usernamePattern.MatchString(login) {
		return invalidRegistrationField("login")
	}
	return r.register(ctx, RegistrationIdentity{Login: login, Name: name, Email: email}, password, key)
}

func (r *Registration) register(ctx context.Context, identity RegistrationIdentity, password string, key *string) error {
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
	} else {
		target, err := r.PreviewInvitation(ctx, *key)
		if err != nil {
			return err
		}
		if (target.Email != "" && target.Email != identity.Email) || (target.Login != "" && target.Login != identity.Login) {
			return ErrInvalidInvitation
		}
	}
	verifier, err := HashPassword(ctx, password)
	if errors.Is(err, ErrInvalidRegistration) {
		return invalidRegistrationField("password")
	}
	if err != nil {
		return err
	}
	return r.store.WithRegistrationLock(ctx, func(tx RegistrationTx) error {
		if key != nil {
			if err := tx.CreateInvitedAccount(ctx, identity, verifier, *key); err != nil {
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
			if err := tx.CreateAdministrator(ctx, identity, verifier); err != nil {
				return err
			}
		}
		// An idempotent, permanent installation marker survives deleting all users.
		return tx.SealRegistration(ctx)
	})
}
