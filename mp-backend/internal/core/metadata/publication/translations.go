package publication

import (
	"context"
	"encoding/json"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/messages"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// SubmitTranslationsAs commits object captions and the locale catalog under
// one revision. The live publisher checks localization.update at acceptance.
func (s *Service) SubmitTranslationsAs(ctx context.Context, p access.Principal, expected string, objects map[string]json.RawMessage, locale string, overrides map[string]string) (string, error) {
	if s.db.PublishObjectDefinitions == nil {
		return "", records.ErrUnavailable
	}
	if !metadata.MessageLocale(locale) || overrides == nil {
		return "", metadata.ErrInvalidChange
	}
	s.publishLock.Lock()
	defer s.publishLock.Unlock()
	var src sources
	var changes Changes
	var err error
	if len(objects) > 0 {
		src, changes, err = s.prepareObjects(ctx, expected, objects)
	} else {
		if err = s.recoverPending(ctx); err == nil {
			src, err = s.sources(ctx)
		}
	}
	if err != nil {
		return "", err
	}
	active := s.Snapshot()
	if active == nil || active.Digest() != expected {
		return "", metadata.ErrRevisionConflict
	}
	prior := active.MessageOverrides()[locale]
	if !messages.ValidOverrides(locale, prior, overrides) {
		return "", metadata.ErrInvalidChange
	}
	if len(prior)+len(overrides) > 0 {
		raw, err := json.Marshal(map[string]any{"messages": overrides})
		if err != nil {
			return "", err
		}
		changes.Messages = map[string]json.RawMessage{locale: raw}
	}
	if changes.count() == 0 {
		return "", metadata.ErrInvalidChange
	}
	return s.save(ctx, src, expected, changes, func(next *metadata.Catalog, expected string) error {
		return s.db.PublishObjectDefinitions(ctx, next, expected, p)
	})
}
