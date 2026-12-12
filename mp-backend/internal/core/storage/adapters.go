package storage

import "context"

// Adapter implements the transfer and configuration contracts for exactly one
// provider type. Core owns the choice of adapter for every saved connection.
type Adapter interface {
	Type() string
	Driver
	ConfigRules
}

// Adapters is immutable after application assembly and safe for concurrent
// lookups. Each registered adapter must itself support concurrent transfers.
type Adapters struct{ byType map[string]Adapter }

func NewAdapters(providers ...Adapter) *Adapters {
	byType := make(map[string]Adapter, len(providers))
	for _, adapter := range providers {
		if adapter == nil || adapter.Type() == "" {
			panic("storage adapter requires a type")
		}
		kind := adapter.Type()
		if _, exists := byType[kind]; exists {
			panic("duplicate storage adapter: " + kind)
		}
		byType[kind] = adapter
	}
	return &Adapters{byType: byType}
}

func (a *Adapters) Prepare(ctx context.Context, c Config) (Config, error) {
	if provider := a.byType[c.Type]; provider != nil {
		return provider.Prepare(ctx, c)
	}
	return Config{}, ErrInvalid
}
func (a *Adapters) Validate(c Config) error {
	if provider := a.byType[c.Type]; provider != nil {
		return provider.Validate(c)
	}
	return ErrInvalid
}
func (a *Adapters) Destination(c Config) string {
	if provider := a.byType[c.Type]; provider != nil {
		return provider.Destination(c)
	}
	return ""
}
func (a *Adapters) SameCredentialTarget(old, next Config) bool {
	provider := a.byType[old.Type]
	return old.Type == next.Type && provider != nil && provider.SameCredentialTarget(old, next)
}
func (a *Adapters) Put(ctx context.Context, c Config, key, path string, limit int64) error {
	if provider := a.byType[c.Type]; provider != nil {
		return provider.Put(ctx, c, key, path, limit)
	}
	return ErrInvalid
}
func (a *Adapters) Get(ctx context.Context, c Config, key, path string, limit int64) (string, error) {
	if provider := a.byType[c.Type]; provider != nil {
		return provider.Get(ctx, c, key, path, limit)
	}
	return "", ErrInvalid
}
func (a *Adapters) Probe(ctx context.Context, c Config) error {
	if provider := a.byType[c.Type]; provider != nil {
		return provider.Probe(ctx, c)
	}
	return ErrInvalid
}
