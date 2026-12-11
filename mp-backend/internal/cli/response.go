package cli

import (
	"context"
	"errors"
)

type responseKey struct{}

// WorkingDir returns the calling client's working directory for a remote command.
func WorkingDir(ctx context.Context) string {
	if s, _ := ctx.Value(responseKey{}).(*stream); s != nil {
		return s.cwd
	}
	return ""
}

// Item emits structured data and its display line immediately.
func Item(ctx context.Context, text string, data any) error {
	return emitItem(ctx, Frame{Type: "item", Text: text, hasText: true, Data: data})
}

// ItemData emits a structured item whose text representation is compact JSON.
func ItemData(ctx context.Context, data any) error {
	return emitItem(ctx, Frame{Type: "item", Data: data})
}

func emitItem(ctx context.Context, f Frame) error {
	s, _ := ctx.Value(responseKey{}).(*stream)
	if s == nil {
		return errors.New("no command response in context")
	}
	return s.item(f)
}

// SetResult snapshots the successful result data. Only the return of the
// complete command (including hooks) can actually finish the response.
func SetResult(ctx context.Context, data any) error {
	s, _ := ctx.Value(responseKey{}).(*stream)
	if s == nil {
		return errors.New("no command response in context")
	}
	return s.setResult(data)
}
