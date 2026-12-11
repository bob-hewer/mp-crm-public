package cli

import (
	"context"
	"errors"
)

// commands declares the names, arguments and help available in both CLI modes.
// A server uses CLI.Subscribe separately to associate a handler with a declaration.
type commands struct {
	globals  map[string]Field
	helpFlag FlagSpec
	entries  map[string]*CommandSpec
}

func newCommands() *commands {
	r := &commands{
		globals:  globalFlags(),
		helpFlag: FlagSpec{Flags: []string{"-h", "--help"}, Description: "Show help"},
		entries:  make(map[string]*CommandSpec),
	}
	r.register(helpCommand)
	r.register(start)
	r.register(Status)
	r.register(EchoCommand)
	r.register(Shutdown)
	return r
}

// Handler receives the validated arguments of one command. A successful
// handler ends its caller's response with End. Returning an error fails the command.
type Handler[T any] func(context.Context, T) error

// Command declares flags and help alongside the conversion to its Go arguments.
// The declaration identifies the command when a service subscribes.
type Command[T any] struct {
	name   string
	spec   *CommandSpec
	decode func(map[string]any) (T, error)
}

func NewCommand[T any](name string, spec CommandSpec, decode func(map[string]any) (T, error)) Command[T] {
	return Command[T]{name: name, spec: &spec, decode: decode}
}

func (r *commands) register[T any](cmd Command[T]) {
	if _, exists := r.entries[cmd.name]; exists {
		panic("duplicate CLI declaration: " + cmd.name)
	}
	r.entries[cmd.name] = cmd.spec
}

type StatusArgs struct{}
type ShutdownArgs struct{}

func noFlags[T any](params map[string]any) (T, error) {
	var args T
	if len(params) != 0 {
		return args, errors.New("unexpected command parameters")
	}
	return args, nil
}
