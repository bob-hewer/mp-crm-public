package app

import (
	"context"
	"time"

	"mpcrm/internal/control"
	"mpcrm/internal/protocol"
)

func echo(ctx context.Context, params map[string]any, emit control.Emit) (map[string]any, error) {
	text, err := protocol.Value[string](params, "text")
	if err != nil {
		return nil, err
	}
	count, err := protocol.Value[int64](params, "count")
	if err != nil {
		return nil, err
	}
	interval, err := protocol.Value[int64](params, "intervalMs")
	if err != nil {
		return nil, err
	}
	for i := int64(1); i <= count; i++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if i > 1 && interval > 0 {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(time.Duration(interval) * time.Millisecond):
			}
		}
		if err := emit("item", map[string]any{"index": i, "text": text}); err != nil {
			return nil, err
		}
	}
	return map[string]any{"count": count}, nil
}
