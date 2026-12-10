package cli

import (
	"context"
	"fmt"
)

// Handler is the signature of a subscriber to one typed command.
type Handler[T any] func(context.Context, T) (Reply, error)

// Command identifies a command and converts validated flags to its Go arguments.
type Command[T any] struct {
	name   string
	decode func(map[string]any) (T, error)
}

func NewCommand[T any](name string, decode func(map[string]any) (T, error)) Command[T] {
	return Command[T]{name: name, decode: decode}
}

// Subscribe is called while the application wires its services, before Prepare.
func (command Command[T]) Subscribe(bus *CLI, handler Handler[T]) error {
	spec, ok := bus.catalog.Command(command.name)
	if !ok || spec.Execution != "remote" {
		return fmt.Errorf("unknown remote command %q", command.name)
	}
	if handler == nil || command.decode == nil {
		return fmt.Errorf("missing decoder or handler for %q", command.name)
	}
	if bus.dispatcher != nil {
		return fmt.Errorf("cannot subscribe after the CLI has started")
	}
	if bus.handlers[command.name] != nil {
		return fmt.Errorf("duplicate subscriber for %q", command.name)
	}
	bus.handlers[command.name] = func(ctx context.Context, params map[string]any, emit emitFrame) (Reply, error) {
		args, err := command.decode(params)
		if err != nil {
			return Reply{}, err
		}
		ctx = context.WithValue(ctx, outputKey{}, outputRoute{bus: bus, send: emit})
		return handler(ctx, args)
	}
	return nil
}

type EchoArgs struct {
	Text       string
	Count      int64
	IntervalMs int64
}

type StatusArgs struct{}
type ShutdownArgs struct{}

var (
	Status      = NewCommand("status", noFlags[StatusArgs])
	Shutdown    = NewCommand("shutdown", noFlags[ShutdownArgs])
	EchoCommand = NewCommand("echo", echoArgs)
)

func noFlags[T any](params map[string]any) (T, error) {
	var args T
	if len(params) != 0 {
		return args, fmt.Errorf("unexpected command parameters")
	}
	return args, nil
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
