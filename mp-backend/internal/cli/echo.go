package cli

import (
	"context"
	"fmt"
	"time"
)

// echo streams each item immediately. The request context controls the delay
// between items so a disconnected caller can stop a long sequence.
func (s *Server) echo(ctx context.Context, args EchoArgs) error {
	for i := int64(1); i <= args.Count; i++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		if i > 1 && args.IntervalMs > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(args.IntervalMs) * time.Millisecond):
			}
		}
		if err := s.cli.responseItem(ctx, "item", args.Text, map[string]any{"index": i, "text": args.Text}); err != nil {
			return err
		}
	}
	return s.cli.endReply(ctx, Reply{Message: fmt.Sprintf("Items sent: %d", args.Count), Data: map[string]any{"count": args.Count}})
}

type EchoArgs struct {
	Text       string
	Count      int64
	IntervalMs int64
}

func echoArgs(params map[string]any) (EchoArgs, error) {
	var args EchoArgs
	var err error
	if args.Text, err = Value[string](params, "text"); err != nil {
		return args, err
	}
	if args.Count, err = Value[int64](params, "count"); err != nil {
		return args, err
	}
	args.IntervalMs, err = Value[int64](params, "intervalMs")
	return args, err
}
