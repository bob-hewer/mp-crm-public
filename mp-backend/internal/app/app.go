// Package app owns process initialization.
package app

import (
	"fmt"
	"io"

	"mpcrm/internal/cli"
)

func Run(args []string, out, diagnostics io.Writer) int {
	console, err := cli.New(args, out, diagnostics)
	if err != nil {
		fmt.Fprintln(diagnostics, err)
		return cli.ExitCode(err)
	}
	if _, client := console.Current.(*cli.Client); client {
		return console.Run()
	}

	// Initialize server-only services here when the application acquires them.
	return console.Run()
}
