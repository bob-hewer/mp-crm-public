package app

import (
	"context"
	"fmt"
	"time"

	"mpcrm/internal/cli"
)

type echoService struct{ bus *cli.CLI }

func registerEchoService(bus *cli.CLI) error {
	service := echoService{bus}
	return cli.EchoCommand.Subscribe(bus, service.handle)
}

func (s echoService) handle(ctx context.Context, args cli.EchoArgs) (cli.Reply, error) {
	for i := int64(1); i <= args.Count; i++ {
		if err := ctx.Err(); err != nil {
			return cli.Reply{}, err
		}
		if i > 1 && args.IntervalMs > 0 {
			select {
			case <-ctx.Done():
				return cli.Reply{}, ctx.Err()
			case <-time.After(time.Duration(args.IntervalMs) * time.Millisecond):
			}
		}
		if err := s.bus.EchoItem(ctx, "item", args.Text, map[string]any{"index": i, "text": args.Text}); err != nil {
			return cli.Reply{}, err
		}
	}
	return s.bus.Summary(fmt.Sprintf("Items sent: %d", args.Count), map[string]any{"count": args.Count}), nil
}
